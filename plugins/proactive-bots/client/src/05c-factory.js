    async function requestFactoryPlan(store, message) {
      const result = await store.api(API.BOTS, {method:'POST', body:{
        action:'plan_submit', botId:message.botId, messageId:message.id,
      }});
      const row = result?.userVisibleMessage;
      if (!row?.metadata?.factory?.runId) throw new Error(store.t('factory.unknown'));
      store.applyFrame({id:0, type:'chat.message', payload:row});
      return row.metadata.factory.runId;
    }

    function FactoryProposal({ message, store, t }) {
      const f = message.metadata.factory;
      const [busy, setBusy] = useState(false);
      return h('section', { className:'dots-factory-proposal' },
        h('strong', null, f.providerLabel || t('factory.plan')),
        h('button', { type:'button', className:'dots-icon-btn dots-icon-btn-xs', title:t('reply.action'),
          'aria-label':t('reply.action'), onClick:()=>store.setReplyTarget(message.botId, {
            messageId:message.id, role:'assistant', quote:buildFullMessageReplyQuote(message.text, REPLY_QUOTE_MAX_UNITS), isSelection:false,
          }) }, h(SmallIcon,{kind:'reply',size:14})),
        h('div', { style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'} }, message.text),
        f.criteria.length ? h('ul', null, ...f.criteria.map((s,i)=>h('li',{key:i},s))) : null,
        f.state === 'proposed' && f.providerId ? h(Fragment, null,
          h('p',{className:'dots-hint'},t('factory.hint')),
          h('button', { type:'button', className:'dots-btn dots-btn-sm', disabled:busy,
            onClick:async () => {
              if (busy) return;
              setBusy(true);
              try { await requestFactoryPlan(store,message); }
              catch (error) { store.showToast(/Planner unavailable/.test(error?.message) ? t('factory.unavailable') : t('factory.unknown'),'error'); }
              finally { setBusy(false); }
            }}, t('factory.plan'))) :
          h('p',{role:'status'},f.runId ? t('factory.sent') + ' ' + f.runId : t(f.state === 'proposed' ? 'factory.unavailable' : f.state === 'submitting' ? 'factory.sending' : 'factory.unknown')));
    }
