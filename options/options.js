// 设置页：目前只有「数据源」一项。
import { DATA_SOURCE_OPTIONS } from '../datasource/index.js';
import { getSettings, saveSettings } from '../shared/storage.js';

const container = document.getElementById('dataSourceOptions');
const savedMsg = document.getElementById('savedMsg');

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
}

document.getElementById('btnSave').addEventListener('click', async () => {
  const checked = container.querySelector('input[name="dataSource"]:checked');
  if (!checked) return;
  await saveSettings({ dataSource: checked.value });
  savedMsg.hidden = false;
  setTimeout(() => (savedMsg.hidden = true), 1500);
});

init();
