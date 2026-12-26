    // Keep uploaded bytes in the scoped attachment store, never in the trigger,
    // draft preferences, remote URLs, or persisted conversation metadata.
    const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
    const MAX_PHOTOS = 4;
    const PHOTO_BUDGET = 5 * 1024 * 1024;
    const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

    function attachmentType(file) {
      return String(file?.mediaType || file?.mimeType || file?.type || '').toLowerCase();
    }

    async function prepareDotsAttachment(file, staged, t) {
      if (staged.length >= 8) throw new Error(dotsText(t, 'Up to 8 files per message', 'К сообщению можно прикрепить до 8 файлов'));
      if (!file?.size || file.size > MAX_UPLOAD_BYTES) {
        throw new Error(dotsText(t, 'Choose a non-empty file up to 15 MB', 'Выберите непустой файл до 15 МБ'));
      }
      const mime = attachmentType(file);
      if (!mime.startsWith('image/')) return file;
      if (!PHOTO_TYPES.includes(mime)) {
        throw new Error(dotsText(t, 'Use PNG, JPEG, WebP or GIF', 'Подойдут PNG, JPEG, WebP или GIF'));
      }
      const photos = staged.filter(a => PHOTO_TYPES.includes(attachmentType(a)));
      if (photos.length >= MAX_PHOTOS) throw new Error(dotsText(t, 'Up to 4 photos per message', 'К сообщению можно прикрепить до 4 фото'));
      // Allocate a fair share even when photos arrive in separate paste events.
      const remaining = PHOTO_BUDGET - photos.reduce((sum, a) => sum + Number(a.sizeBytes ?? a.size ?? 0), 0);
      const budget = Math.min(PHOTO_BUDGET / MAX_PHOTOS, remaining);
      const failed = dotsText(t, 'Could not process this photo. Try a smaller PNG or JPEG.', 'Не удалось обработать фото. Выберите PNG или JPEG поменьше.');
      if (typeof createImageBitmap !== 'function') {
        if (file.size <= budget && mime !== 'image/gif') return file;
        throw new Error(failed);
      }
      let bitmap;
      try {
        bitmap = await createImageBitmap(file);
        if (!bitmap.width || !bitmap.height) throw new Error(failed);
        const longest = Math.max(bitmap.width, bitmap.height);
        if (longest <= 2048 && file.size <= budget && mime !== 'image/gif') return file;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        let scale = Math.min(1, 2048 / longest);
        for (const quality of [0.92, 0.86, 0.8, 0.76]) {
          canvas.width = Math.max(1, Math.round(bitmap.width * scale));
          canvas.height = Math.max(1, Math.round(bitmap.height * scale));
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          const format = mime === 'image/jpeg' ? mime : 'image/webp';
          const blob = await new Promise(resolve => canvas.toBlob(resolve, format, quality));
          if (!blob?.size) break;
          if (blob.size <= budget && PHOTO_TYPES.includes(blob.type)) {
            const ext = blob.type === 'image/jpeg' ? 'jpg' : blob.type.slice(6);
            const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
            return new File([blob], base + '.' + ext, { type: blob.type });
          }
          scale *= Math.min(0.86, Math.sqrt(budget / blob.size));
        }
      } catch {
        // A corrupt clipboard item or unsupported decoder must not block other files.
      } finally {
        bitmap?.close?.();
      }
      throw new Error(failed);
    }

    function scopedPhotoUrl(attachment, botId) {
      if (!botId || (attachment?.botId && attachment.botId !== botId)
          || !PHOTO_TYPES.includes(attachmentType(attachment))) return null;
      // Do not fetch a URL supplied by a message. Rebuild the owner-scoped path.
      if (attachment.id) return API.ATTACHMENTS + '?id=' + encodeURIComponent(attachment.id) + '&botId=' + encodeURIComponent(botId);
      // Older local history can have just a validated raster preview.
      const legacy = attachment.previewDataUrl;
      return typeof legacy === 'string' && legacy.startsWith('data:' + attachmentType(attachment) + ';base64,') ? legacy : null;
    }

    async function loadDotsPhoto(store, path, signal) {
      if (!path?.startsWith(API.ATTACHMENTS + '?id=')) throw new Error('Invalid attachment path');
      const response = await store.fetchImpl(path, { method: 'GET', signal, credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) throw new Error('Attachment unavailable');
      const blob = await response.blob();
      if (!PHOTO_TYPES.includes(blob.type) || !blob.size || blob.size > MAX_UPLOAD_BYTES) throw new Error('Invalid photo');
      return URL.createObjectURL(blob);
    }

    function ChatPhoto({ attachment, botId, store, t, compact = false }) {
      const path = scopedPhotoUrl(attachment, botId);
      const [photo, setPhoto] = useState(null);
      const [zoom, setZoom] = useState(false);
      const dialog = useRef(null);
      const anchor = useRef(null);
      const src = path?.startsWith('data:') ? path : (photo?.path === path ? photo.src : null);
      const label = attachment.name || dotsText(t, 'Photo', 'Фото');
      useEffect(() => {
        if (!path || path.startsWith('data:')) return;
        const controller = new AbortController();
        const signal = controller.signal;
        let objectUrl;
        let observer;
        const load = async () => {
          observer?.disconnect();
          try {
            objectUrl = await loadDotsPhoto(store, path, signal);
            if (signal.aborted) URL.revokeObjectURL(objectUrl);
            else setPhoto({ path, src: objectUrl });
          } catch {
            if (!signal.aborted) setPhoto({ path, error: true });
          }
        };
        if (compact || typeof IntersectionObserver !== 'function' || !anchor.current) void load();
        else {
          observer = new IntersectionObserver(entries => {
            if (entries.some(item => item.isIntersecting)) void load();
          }, { rootMargin: '320px' });
          observer.observe(anchor.current);
        }
        return () => {
          observer?.disconnect();
          controller.abort();
          if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
      }, [store, path, compact]);
      if (!path || (photo?.path === path && photo.error)) {
        return h('span', { className: 'dots-photo-missing', title: label },
          h(SmallIcon, { kind: 'image' }), dotsText(t, 'Photo unavailable', 'Фото недоступно'));
      }
      return h(Fragment, null,
        h('button', {
          type: 'button', ref: anchor, className: 'dots-photo-open' + (compact ? ' is-thumb' : ''),
          disabled: !src, 'aria-haspopup': 'dialog',
          'aria-label': dotsText(t, 'View photo ', 'Открыть фото ') + label,
          onClick: () => dialog.current?.showModal(),
        }, src
          ? h('img', { src, alt: label, decoding: 'async', className: compact ? 'dots-attach-thumb' : 'dots-bubble-img',
              onError: () => setPhoto({ path, error: true }) })
          : h(SmallIcon, { kind: 'image', size: 20 })),
        src ? h('dialog', {
          ref: dialog, 'aria-label': label, className: 'dots-photo-dialog',
          onClick: e => { if (e.target === e.currentTarget) e.currentTarget.close(); },
          onClose: () => setZoom(false),
        },
          h('button', { type: 'button', className: 'dots-bare-icon', 'aria-label': t('actions.close'),
            onClick: () => dialog.current?.close() }, h(SmallIcon, { kind: 'close', size: 18 })),
          h('button', { type: 'button', className: 'dots-photo-zoom', 'aria-pressed': zoom,
            'aria-label': zoom ? dotsText(t, 'Fit photo', 'Вписать фото') : dotsText(t, 'Actual size', 'Исходный размер'),
            onClick: () => setZoom(v => !v) },
            h('img', { src, alt: label }))) : null);
    }
