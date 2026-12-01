// 设置页：数据源、发送驱动、开场白模板、默认称呼、发送节奏。
import { DATA_SOURCE_OPTIONS } from '../datasource/index.js';
import { getSettings, saveSettings } from '../shared/storage.js';
import { splitTemplates } from '../shared/template.js';

const $ = (id) => document.getElementById(id);
const container = $('dataSourceOptions');
const templatesEl = $('templates');
const defaultNameEl = $('defaultName');

const NUMBER_FIELDS = ['intervalMinSec', 'intervalMaxSec', 'batchSize', 'batchRestMinMin', 'batchRestMaxMin', 'dailyLimit', 'sessionLimit'];
const TIME_FIELDS = ['windowStart', 'windowEnd'];

function updateCount() {
  const n = splitTemplates(templatesEl.value).length;
  $('templateCount').textContent = n ? `当前识别到 ${n} 条开场白。` : '还没有填写开场白。';
}

/** 读取并校验节奏参数，返回 { values } 或 { error }。 */
function readPacing() {
  const v = {};
  for (const key of NUMBER_FIELDS) {
    const n = Number($(key).value);
    if ($(key).value === '' || !Number.isFinite(n) || n < 0) return { error: '节奏参数必须填写非负数字。' };
    v[key] = n;
  }
  for (const key of TIME_FIELDS) {
    if (!/^\d{2}:\d{2}$/.test($(key).value)) return { error: '请填写完整的发送时间段。' };
    v[key] = $(key).value;
  }
  if (v.intervalMinSec < 5) return { error: '每条间隔最小不能少于 5 秒。' };
  if (v.intervalMinSec > v.intervalMaxSec) return { error: '每条间隔的最小值不能大于最大值。' };
  if (v.batchRestMinMin > v.batchRestMaxMin) return { error: '批间休息的最小值不能大于最大值。' };
  if (v.batchSize < 1 || v.dailyLimit < 1 || v.sessionLimit < 1) return { error: '每批数量、每日上限、会话上限至少为 1。' };
  for (const key of ['batchSize', 'dailyLimit', 'sessionLimit']) v[key] = Math.floor(v[key]);
  return { values: v };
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
  for (const radio of document.querySelectorAll('input[name="sendDriver"]')) radio.checked = radio.value === settings.sendDriver;
  templatesEl.value = settings.templates;
  defaultNameEl.value = settings.defaultName;
  for (const key of [...NUMBER_FIELDS, ...TIME_FIELDS]) $(key).value = settings[key];
  updateCount();
}

templatesEl.addEventListener('input', updateCount);

$('btnSave').addEventListener('click', async () => {
  const pacing = readPacing();
  $('pacingError').hidden = !pacing.error;
  $('pacingError').textContent = pacing.error || '';
  if (pacing.error) return;
  const checked = container.querySelector('input[name="dataSource"]:checked');
  const driver = document.querySelector('input[name="sendDriver"]:checked');
  await saveSettings({
    ...(checked ? { dataSource: checked.value } : {}),
    ...(driver ? { sendDriver: driver.value } : {}),
    templates: templatesEl.value,
    defaultName: defaultNameEl.value.trim(),
    ...pacing.values,
  });
  $('savedMsg').hidden = false;
  setTimeout(() => ($('savedMsg').hidden = true), 1500);
});

init();
