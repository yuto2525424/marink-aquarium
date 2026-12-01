// App Store の紹介ページに、動画（アプリプレビュー）と画像（スクリーンショット）を入れる。
// 設定は store/config.json。Codemagic の「store-assets」ワークフローから動かす。
// 鍵は Codemagic が用意する環境変数（APP_STORE_CONNECT_*）を使い、値はどこにも表示しない。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DIR = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
const API = "https://api.appstoreconnect.apple.com";
const { APP_STORE_CONNECT_ISSUER_ID: ISS, APP_STORE_CONNECT_KEY_IDENTIFIER: KID } = process.env;
// 鍵は「PEM の文字列」「\n が文字で入った PEM」「ファイルの場所」「中身だけ（base64）」のどれでも読めるようにする
function loadKey() {
  let raw = (process.env.APP_STORE_CONNECT_PRIVATE_KEY || "").trim().replace(/^['"]|['"]$/g, "");
  const filePath = raw.replace(/^@file:/, "");
  if (!/BEGIN/.test(raw) && raw.length < 300 && fs.existsSync(filePath)) raw = fs.readFileSync(filePath, "utf8").trim();
  raw = raw.replace(/\\n/g, "\n").replace(/\r/g, "");
  // 形だけを表示（値は表示しない）
  console.log("・鍵の形：", JSON.stringify({ length: raw.length, pem: /BEGIN/.test(raw), lines: raw.split("\n").length }));
  if (/BEGIN/.test(raw)) {
    const body = raw.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    raw = "-----BEGIN PRIVATE KEY-----\n" + body.match(/.{1,64}/g).join("\n") + "\n-----END PRIVATE KEY-----\n";
  } else {
    let body = raw.replace(/\s+/g, "");
    try { const dec = Buffer.from(body, "base64").toString("utf8"); if (/BEGIN/.test(dec)) body = dec.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""); } catch (e) {}
    raw = "-----BEGIN PRIVATE KEY-----\n" + body.match(/.{1,64}/g).join("\n") + "\n-----END PRIVATE KEY-----\n";
  }
  return crypto.createPrivateKey(raw);
}
if (!ISS || !KID || !process.env.APP_STORE_CONNECT_PRIVATE_KEY) throw new Error("App Store Connect の鍵が見つかりません");
const KEY = loadKey();

const b64u = (b) => Buffer.from(b).toString("base64url");
function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "ES256", kid: KID, typ: "JWT" }));
  const body = b64u(JSON.stringify({ iss: ISS, iat: now, exp: now + 15 * 60, aud: "appstoreconnect-v1" }));
  const sig = crypto.sign("sha256", Buffer.from(head + "." + body), { key: KEY, dsaEncoding: "ieee-p1363" });
  return head + "." + body + "." + b64u(sig);
}
async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 600)}`);
  return text ? JSON.parse(text) : {};
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log("・", ...a);

async function upload(kind, setType, setId, file, extra) {
  const buf = fs.readFileSync(path.join(DIR, "assets", file));
  const res = await api("POST", "/v1/" + kind, {
    data: { type: kind, attributes: Object.assign({ fileName: file, fileSize: buf.length }, extra || {}), relationships: { [setType]: { data: { type: setType + "s", id: setId } } } },
  });
  const id = res.data.id;
  for (const op of res.data.attributes.uploadOperations) {
    const headers = {};
    (op.requestHeaders || []).forEach((h) => { headers[h.name] = h.value; });
    const r = await fetch(op.url, { method: op.method, headers, body: buf.subarray(op.offset, op.offset + op.length) });
    if (!r.ok) throw new Error(`アップロード失敗 ${file} ${r.status}`);
  }
  await api("PATCH", `/v1/${kind}/${id}`, { data: { type: kind, id, attributes: { uploaded: true, sourceFileChecksum: crypto.createHash("md5").update(buf).digest("hex") } } });
  log("送信", file);
  return id;
}
async function waitDone(kind, ids) {
  for (let i = 0; i < 90; i++) {
    const st = await Promise.all(ids.map((id) => api("GET", `/v1/${kind}/${id}`).then((r) => r.data.attributes.assetDeliveryState || {})));
    const bad = st.find((s) => s.state === "FAILED");
    if (bad) throw new Error(kind + " の処理に失敗: " + JSON.stringify(bad.errors || bad));
    if (st.every((s) => s.state === "COMPLETE")) return log(kind, "の処理が完了");
    await wait(10000);
  }
  throw new Error(kind + " の処理が終わりません");
}

(async () => {
  const app = cfg.appId;
  const v = (await api("GET", `/v1/apps/${app}/appStoreVersions?filter[versionString]=${cfg.version}&filter[platform]=IOS`)).data[0];
  if (!v) throw new Error("バージョン " + cfg.version + " がありません");
  log("バージョン", cfg.version, v.attributes.appStoreState);
  const loc = (await api("GET", `/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations`)).data.find((l) => l.attributes.locale === cfg.locale);
  if (!loc) throw new Error("言語 " + cfg.locale + " がありません");

  // ── 画像 ──
  const sets = (await api("GET", `/v1/appStoreVersionLocalizations/${loc.id}/appScreenshotSets`)).data;
  log("いまの画像セット", sets.map((s) => s.attributes.screenshotDisplayType).join(", ") || "なし");
  let set = sets.find((s) => cfg.displayTypes.includes(s.attributes.screenshotDisplayType));
  let displayType = set && set.attributes.screenshotDisplayType;
  for (const t of set ? [] : cfg.displayTypes) {
    try {
      set = (await api("POST", "/v1/appScreenshotSets", { data: { type: "appScreenshotSets", attributes: { screenshotDisplayType: t }, relationships: { appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: loc.id } } } } })).data;
      displayType = t;
      break;
    } catch (e) { log("この種類では作れません", t); }
  }
  if (!set) throw new Error("画像セットを作れませんでした");
  log("使う画像セット", displayType);
  const old = (await api("GET", `/v1/appScreenshotSets/${set.id}/appScreenshots`)).data;
  for (const s of old) await api("DELETE", "/v1/appScreenshots/" + s.id);
  if (old.length) log("古い画像を外した", old.length);
  const shotIds = [];
  for (const f of cfg.screenshots) shotIds.push(await upload("appScreenshots", "appScreenshotSet", set.id, f));
  await waitDone("appScreenshots", shotIds);
  await api("PATCH", `/v1/appScreenshotSets/${set.id}/relationships/appScreenshots`, { data: shotIds.map((id) => ({ type: "appScreenshots", id })) });
  log("画像の並び順をそろえた");

  // ── 動画（画像セットと同じ画面サイズ）──
  if (cfg.previews && cfg.previews.length) {
    const previewType = displayType.replace(/^APP_/, "");
    const psets = (await api("GET", `/v1/appStoreVersionLocalizations/${loc.id}/appPreviewSets`)).data;
    let pset = psets.find((s) => s.attributes.previewType === previewType);
    if (!pset) pset = (await api("POST", "/v1/appPreviewSets", { data: { type: "appPreviewSets", attributes: { previewType }, relationships: { appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: loc.id } } } } })).data;
    const oldP = (await api("GET", `/v1/appPreviewSets/${pset.id}/appPreviews`)).data;
    for (const p of oldP) await api("DELETE", "/v1/appPreviews/" + p.id);
    const pids = [];
    for (const f of cfg.previews) pids.push(await upload("appPreviews", "appPreviewSet", pset.id, f, { mimeType: "video/mp4", previewFrameTimeCode: cfg.previewFrame || "00:00:03:00" }));
    await waitDone("appPreviews", pids);
  }

  // ── 審査に出す ──
  if (cfg.submit) {
    const build = (await api("GET", `/v1/appStoreVersions/${v.id}/build`)).data;
    if (!build) throw new Error("このバージョンにビルドがありません");
    const open = (await api("GET", `/v1/reviewSubmissions?filter[app]=${app}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW`)).data;
    const sub = open[0] || (await api("POST", "/v1/reviewSubmissions", { data: { type: "reviewSubmissions", attributes: { platform: "IOS" }, relationships: { app: { data: { type: "apps", id: app } } } } })).data;
    const items = (await api("GET", `/v1/reviewSubmissions/${sub.id}/items`)).data;
    if (!items.length) await api("POST", "/v1/reviewSubmissionItems", { data: { type: "reviewSubmissionItems", relationships: { reviewSubmission: { data: { type: "reviewSubmissions", id: sub.id } }, appStoreVersion: { data: { type: "appStoreVersions", id: v.id } } } } });
    const done = await api("PATCH", "/v1/reviewSubmissions/" + sub.id, { data: { type: "reviewSubmissions", id: sub.id, attributes: { submitted: true } } });
    log("審査に提出しました", done.data.attributes.state);
  }
})().catch((e) => { console.error("エラー:", e.message); process.exit(1); });
