// MIT minishlab/blink-multilingual-64M-int8. The loader's binary layout,
// tokenizer parser and installer must all move together when upgrading.
export const BLINK_REVISION = '6221f95907a4522e78e9e7663ec65bf86edcffa7';
export const BLINK_FILES = Object.freeze([
  Object.freeze({ name: 'tokenizer.json', size: 11647800,
    sha: 'ef35c27d219591f17dede1e0c14f4c5b9ccf5240faad4b1bb24bcbf51470b97d' }),
  Object.freeze({ name: 'model.safetensors', size: 64000088,
    sha: '728507cfe6788644c6186c18d883c3804468cd14fa317d938a596c12b34df88d' }),
]);
export const BLINK_BYTES = BLINK_FILES.reduce((sum, file) => sum + file.size, 0);
