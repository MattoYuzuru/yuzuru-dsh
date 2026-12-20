# A2UI 1.0 schemas

The files in `v1_0/json` and `catalogs/basic/v1` are unchanged copies from
[a2ui-project/a2ui at 24d1bf9c830071f74c9c908433e73cc6cbe0aa33](https://github.com/a2ui-project/a2ui/tree/24d1bf9c830071f74c9c908433e73cc6cbe0aa33).
They are distributed under [Apache License 2.0](LICENSE).

Run `node scripts/a2ui-compile.mjs` from the plugin directory to regenerate the
standalone validator with the locked development dependencies. The generator
resolves schema references locally, including the plugin's catalog. The browser
does not compile schemas or fetch catalogs.
