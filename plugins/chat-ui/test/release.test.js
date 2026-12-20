import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { guidance } from '../prompt.js';
import { validateA2UI } from '../src/a2ui.js';
import { validateChart } from '../src/chart.js';
import { validateDiagram } from '../src/diagram.js';
import { parseData } from '../src/state.js';
import { validateWidget } from '../src/widgets.js';
import outputs from './fixtures/release-outputs.json' with { type: 'json' };

const routes = {
  'openai-medium': ['openai', 'gpt-6.2-sol', 'medium'],
  'openai-high': ['openai', 'gpt-6.2-sol', 'high'],
  deepseek: ['deepseek-official', 'deepseek-flash', null],
  glm: ['zai-54', 'glm-5.4', null],
};
const formats = {
  flowchart: 'mermaid',
  'monthly-bars': 'dsh-chart',
  mortgage: 'dsh-ui',
  a2ui: 'a2ui',
  'plain-text': 'text',
};
const guidanceHash = createHash('sha256').update(guidance).digest('hex');
// release-outputs.json is a recorded live run made with the 0.2 guidance. The
// output content is still validated below; its recorded prompt hash is kept as
// historical evidence instead of being rewritten after later prompt edits.
const historicalGuidanceHash = 'd3b6d82faea104d1913e048f394c9bdb98503cddcc9a4241bd233bb35c531843';

test('release captures every approved route and case once', () => {
  const expected = Object.keys(routes).flatMap(route => Object.keys(formats).map(kind => `${route}/${kind}`));
  assert.deepEqual(outputs.map(output => `${output.route}/${output.case}`).sort(), expected.sort());
});

for (const output of outputs) {
  test(`release model response ${output.route}/${output.case}`, () => {
    const [provider, model, effort] = routes[output.route];
    assert.deepEqual([output.provider, output.model, output.requestedEffort], [provider, model, effort]);
    if (effort) assert.equal(output.reasoningEffort, effort);
    assert.equal(output.dispatched, true);
    assert.equal(output.finish, 'stop');
    assert.ok([guidanceHash, historicalGuidanceHash].includes(output.systemSha256));
    assert.equal(output.lang, formats[output.case]);

    switch (output.lang) {
      case 'mermaid': {
        const diagram = validateDiagram(output.source);
        assert.match(diagram, /^(flowchart|graph)\b/i);
        for (const step of [/провер|данных достаточно/iu, /доработ/iu, /согласован/iu, /закры/iu]) assert.match(diagram, step);
        break;
      }
      case 'dsh-chart': {
        const chart = validateChart(parseData(output.source));
        assert.equal(chart.type, 'bar');
        assert.deepEqual(chart.labels.map(label => label.toLowerCase().slice(0, 3)), ['янв', 'фев', 'мар', 'апр']);
        assert.deepEqual(chart.series.map(series => series.data), [[14, 21, 17, 26]]);
        break;
      }
      case 'dsh-ui': {
        const widget = validateWidget(parseData(output.source));
        assert.deepEqual(widget, { v: 1, template: 'mortgage', priceRub: 9600000, downRub: 2400000, annualPct: 11.5, years: 18 });
        break;
      }
      case 'a2ui': {
        const form = parseData(output.source);
        validateA2UI(form);
        const surface = form.createSurface;
        const city = surface.components.find(component => component.component === 'TextField' && component.label === 'Город');
        const direct = surface.components.find(component => /^(?:CheckBox|Checkbox)$/.test(component.component) && component.label === 'Без пересадок');
        assert.equal(surface.dataModel[city.value['@path'].slice(1)], 'Казань');
        assert.equal(surface.dataModel[direct.value['@path'].slice(1)], false);
        assert.equal(surface.components.some(component => component.component === 'Button'), false);
        break;
      }
      case 'text':
        assert.match(output.source, /^Казань\.?$/iu);
        break;
    }
  });
}
