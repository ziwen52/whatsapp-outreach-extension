// 设置页：数据源、开场白模板、默认称呼。
import { DATA_SOURCE_OPTIONS } from '../datasource/index.js';
import { getSettings, saveSettings } from '../shared/storage.js';
import { splitTemplates } from '../shared/template.js';

const container = document.getElementById('dataSourceOptions');
const templatesEl = document.getElementById('templates');
const defaultNameEl = document.getElementById('defaultName');
const countEl = document.getElementById('templateCount');
const savedMsg = document.getElementById('savedMsg');

function updateCount() {
  const n = splitTemplates(templatesEl.value).length;
  countEl.textContent = n ? `当前识别到 ${n} 条开场白。` : '还没有填写开场白。';
}

async function init() {
  const settings = await getSettings();
  for (const opt of DATA_SOURCE_OPTIONS) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'dataSource';
    radio.value = opt.value;
    radio.disabled = !opt.available;
    radio.checked = settings.dataSource === opt.value;
    label.append(radio, ' ', opt.label);
    container.append(label);
  }
  templatesEl.value = settings.templates;
  defaultNameEl.value = settings.defaultName;
  updateCount();
}

templatesEl.addEventListener('input', updateCount);

document.getElementById('btnSave').addEventListener('click', async () => {
  const checked = container.querySelector('input[name="dataSource"]:checked');
  await saveSettings({
    ...(checked ? { dataSource: checked.value } : {}),
    templates: templatesEl.value,
    defaultName: defaultNameEl.value.trim(),
  });
  savedMsg.hidden = false;
  setTimeout(() => (savedMsg.hidden = true), 1500);
});

init();
