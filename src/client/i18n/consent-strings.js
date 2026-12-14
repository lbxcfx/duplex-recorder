/**
 * 授权流程文案：仅中文/英文两种，且**跟随协议文本语言**（签中文版=中文界面，签英文版=英文界面），
 * 不跟随站点界面语言——表单标签必须与所签法律文本同语言，故不参与 i18n 主键清单。
 * 键 = 中文原文（与服务端 portal/consent.js 的报错文案一致）。
 */
export const CONSENT_EN = {
  "授权": "Authorize",
  "✓ 已授权": "✓ Authorized",
  "协议文本：{0}（版本 {1}）": "Statement: {0} (version {1})",
  "切换为英文文本": "Switch to English",
  "切换为中文文本": "Switch to Chinese",
  "请先阅读协议全文并勾选\"已阅读并完全理解\"": "Please read the full statement and tick \"I have read and fully understand it\"",
  "未满 18 周岁须由监护人线下签署，请联络采集方": "If you are under 18, this must be signed offline by your guardian; please contact the collector",
  "请填写{0}": "Please enter your {0}",
  "姓名": "Name",
  "身份证号": "ID number",
  "联系电话": "Phone number",
  "常住地址": "Residential address",
  "请先在签名框内手写签名": "Please sign by hand in the signature box first",
  "授权完成，感谢配合": "Authorization completed. Thank you",
  "会议数据采集授权": "Meeting Data Collection Authorization",
  "切换文本": "Switch text",
  "我已阅读并完全理解上述声明的全部内容": "I have read and fully understand everything in the statement above",
  "我确认已年满 18 周岁": "I confirm that I am at least 18 years old",
  "手写签名（请用手指在框内签名）": "Handwritten signature (sign in the box with your finger)",
  "清除重写": "Clear and re-sign",
  "签名必须在手机上完成：请用手机浏览器打开本站并登录同一账号，在「我的会议」中找到本场会议， 点 [授权] 填写信息并手写签名。": "The signature must be made on a phone: open this site in your phone's browser, sign in with the same account, find this meeting under \"My meetings\", and tap [Authorize] to fill in your details and sign by hand.",
  "签名并提交授权": "Sign and submit authorization",
  "fields 必须是对象": "fields must be an object",
  "{0} 必填": "{0} is required",
  "{0} 长度须为 {1}–{2} 字符": "{0} must be {1}–{2} characters",
  "身份证号格式不正确（须为 18 位大陆身份证号）": "Invalid ID number (an 18-digit mainland China ID number is required)",
  "ID No. 须为 2–32 位可打印字符": "ID No. must be 2–32 printable characters",
  "联系电话格式不正确": "Invalid phone number",
  "signature_png 必填": "signature_png is required",
  "signature_png 不是合法 base64": "signature_png is not valid base64",
  "签名图须为 1–{0} 字节": "The signature image must be 1–{0} bytes",
  "签名图须为 PNG": "The signature image must be a PNG",
  "签名图尺寸异常：{0}x{1}": "Unusual signature image size: {0}x{1}",
  "授权协议模板未安装，暂不可签署": "The authorization statement template is not installed; signing is unavailable",
  "session_id 非法": "Invalid session_id",
  "user_id 非法": "Invalid user_id",
  "doc_lang 必须为 zh | en": "doc_lang must be zh | en",
  "须勾选\"已阅读并同意\"": "You must tick \"I have read and agree\"",
  "签名须在手机上完成，请用手机打开本站签署": "The signature must be made on a phone; please open this site on your phone to sign",
  "协议合成失败，请稍后重试：{0}": "Failed to compose the statement, please retry later: {0}",
  "协议合成失败：未产出 PDF": "Failed to compose the statement: no PDF produced",
  "授权协议不存在": "No authorization statement found",
};

/** 授权文案取词：zh 直接返回原文；en 查表，缺译回退原文 */
export function consentText(lang, key, ...args) {
  const s = lang === 'zh' ? key : (CONSENT_EN[key] ?? key);
  return args.length ? s.replace(/{(d+)}/g, (m, i) => (args[i] !== undefined ? String(args[i]) : m)) : s;
}
