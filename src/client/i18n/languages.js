/**
 * 语种元数据：录音语种与界面语言共用同一份列表（contracts/constants.json LANGUAGES）。
 * native：用该语言自己书写的名称（语言选择框里显示，不随界面语言变化）；
 * zh：中文名（中文界面里语种下拉框显示）；dir：书写方向（波斯语、乌尔都语从右到左）。
 */
export const LANGUAGE_INFO = Object.freeze({
  zh: { native: '中文', zh: '中文', dir: 'ltr' },
  en: { native: 'English', zh: '英语', dir: 'ltr' },
  de: { native: 'Deutsch', zh: '德语', dir: 'ltr' },
  fr: { native: 'Français', zh: '法语', dir: 'ltr' },
  es: { native: 'Español', zh: '西班牙语', dir: 'ltr' },
  pt: { native: 'Português', zh: '葡萄牙语', dir: 'ltr' },
  tr: { native: 'Türkçe', zh: '土耳其语', dir: 'ltr' },
  id: { native: 'Bahasa Indonesia', zh: '印度尼西亚语', dir: 'ltr' },
  ja: { native: '日本語', zh: '日语', dir: 'ltr' },
  it: { native: 'Italiano', zh: '意大利语', dir: 'ltr' },
  fa: { native: 'فارسی', zh: '波斯语', dir: 'rtl' },
  hi: { native: 'हिन्दी', zh: '印地语', dir: 'ltr' },
  af: { native: 'Afrikaans', zh: '南非荷兰语', dir: 'ltr' },
  ms: { native: 'Bahasa Melayu', zh: '马来语', dir: 'ltr' },
  sw: { native: 'Kiswahili', zh: '斯瓦希里语', dir: 'ltr' },
  bn: { native: 'বাংলা', zh: '孟加拉语', dir: 'ltr' },
  ur: { native: 'اردو', zh: '乌尔都语', dir: 'rtl' },
  my: { native: 'မြန်မာ', zh: '缅甸语', dir: 'ltr' },
  km: { native: 'ខ្មែរ', zh: '高棉语', dir: 'ltr' },
  tl: { native: 'Tagalog', zh: '他加禄语', dir: 'ltr' },
  lo: { native: 'ລາວ', zh: '老挝语', dir: 'ltr' },
});
