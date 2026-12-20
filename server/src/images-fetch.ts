import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";


// ------------------------------------------------------- character images

export const IMAGE_FETCH_MAX_BYTES = 6_000_000;

/** 先頭バイトから画像形式を判定する（対応形式のみ）。 */
function sniffImageMime(bytes: Uint8Array): string | null {
if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
return null;
}

/**
 * 画像データが最後まで揃っているか（途中で切れていないか）を形式ごとの
 * 終端マーカーで確認する。仲介経由の base64 は転送途中で切れて、欠けた
 * 画像がそのまま保存され表示が崩れた事故があったため、保存前に必須とする。
 */
function imageBytesComplete(bytes: Uint8Array, mime: string): boolean {
const n = bytes.length;
if (mime === "image/png") {
if (n < 12) return false;
const tail = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
return tail.every((b, i) => bytes[n - 12 + i] === b);
}
if (mime === "image/jpeg") return n >= 2 && bytes[n - 2] === 0xff && bytes[n - 1] === 0xd9;
if (mime === "image/webp") {
if (n < 12) return false;
const riffSize = (bytes[4] ?? 0) | ((bytes[5] ?? 0) << 8) | ((bytes[6] ?? 0) << 16) | ((bytes[7] ?? 0) << 24);
return riffSize === n - 8;
}
if (mime === "image/gif") return n >= 1 && bytes[n - 1] === 0x3b;
return false;
}

/** 完全な画像データならその MIME を、壊れている・非対応なら null を返す。 */
export function validImageMime(bytes: Uint8Array): string | null {
const mime = sniffImageMime(bytes);
if (!mime) return null;
return imageBytesComplete(bytes, mime) ? mime : null;
}

/**
 * 画像取得先の安全策（SSRF 対策、2026-11-27 改訂: PR #6 取り込み）。
 * 従来は「取得してよいホスト」の許可リスト（完全一致）方式だったが、リストに
 * 無い公開ホストの画像が黙って欠落する実害が出たため撤廃し、「内部アドレス
 * への取得を遮断する」方式へ切り替えた。公開ホストであればどのホストでも
 * 取得対象にし、危険な宛先（内部アドレス）だけを止める。判定は
 * isBlockedImageTarget がホップごとに行う: ホストがIPアドレスそのものなら
 * その範囲を検査し、ホスト名なら名前解決して解決先の全アドレスを検査する
 * （1件でも内部向けが含まれれば取得しない）。名前解決できない宛先も
 * 取得しない（fail closed）。
 */

/** IPv4 アドレス文字列をオクテット列へ分解する（IP リテラルでなければ null）。 */
function parseIpv4Octets(s: string): [number, number, number, number] | null {
const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
if (!m) return null;
const o: [number, number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
return o.every((n) => n <= 255) ? o : null;
}

/**
 * IPv4 オクテット列が内部向けの範囲か。判定は2段構え:
 * - どちらの段でも遮断（内部サービスへ到達し得る範囲）: 未指定・プライベート・
 *   ループバック・リンクローカル・CGNAT・192.0.0.0/24。
 * - strict の時だけ追加で遮断（予約・文書用・マルチキャスト等）: URL に直接
 *   書かれた IP リテラル向け。名前解決の結果には適用しない — この実行環境の
 *   リゾルバはプロキシの fake-IP 方式で、全ホスト名が 198.18.0.0/15（ベンチ
 *   マーク用範囲）の合成アドレスへ解決されるため、解決結果にまで予約範囲を
 *   広げると公開ホストの画像が全て取得できなくなる。文書用・ベンチマーク用・
 *   マルチキャストの各範囲は内部サービスを指さないため、解決結果では許容する。
 */
function isBlockedIpv4Octets(o: [number, number, number, number], strict: boolean): boolean {
const [a, b, c] = o;
if (a === 0) return true; // 0.0.0.0/8（このホスト・未指定）
if (a === 10) return true; // 10.0.0.0/8 プライベート
if (a === 127) return true; // 127.0.0.0/8 ループバック
if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 プライベート
if (a === 192 && b === 168) return true; // 192.168.0.0/16 プライベート
if (a === 169 && b === 254) return true; // 169.254.0.0/16 リンクローカル（クラウドのメタデータ等）
if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT（共有アドレス空間）
if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF 特殊用途
if (!strict) return false;
if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1（文書用）
if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2（文書用）
if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3（文書用）
if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 ベンチマーク用（予約）
if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 旧6to4リレー（予約）
if (a >= 224) return true; // 224.0.0.0/4 マルチキャスト＋240.0.0.0/4 予約（ブロードキャスト含む）
return false;
}

/**
 * IPv6 アドレス文字列を16ビットグループ列（8個）へ展開する。
 * "::" の圧縮と末尾の埋め込み IPv4（::ffff:192.0.2.1 形式）の両方に対応する。
 * IP リテラルとして解釈できなければ null。
 */
function parseIpv6Groups(s: string): number[] | null {
let t = s.toLowerCase();
const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(t);
if (v4?.[1]) {
const o = parseIpv4Octets(v4[1]);
if (!o) return null;
const idx = t.lastIndexOf(":");
if (idx < 0) return null;
const hi = ((o[0] << 8) | o[1]).toString(16);
const lo = ((o[2] << 8) | o[3]).toString(16);
t = `${t.slice(0, idx)}:${hi}:${lo}`;
}
const halves = t.split("::");
if (halves.length > 2) return null;
const parseSide = (side: string): number[] | null => {
if (side === "") return [];
const parts = side.split(":");
const out: number[] = [];
for (const p of parts) {
if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
out.push(parseInt(p, 16));
}
return out;
};
const left = parseSide(halves[0] ?? "");
if (!left) return null;
if (halves.length === 1) return left.length === 8 ? left : null;
const right = parseSide(halves[1] ?? "");
if (!right) return null;
if (left.length + right.length >= 8) return null;
return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * IPv6 グループ列が内部向けの範囲か。IPv4 と同じ2段構え（strict の時だけ
 * 予約・文書用・マルチキャストも遮断する）。IPv4 射影（::ffff:a.b.c.d）と
 * NAT64 既知プレフィックス（64:ff9b::/96）は埋め込み IPv4 の範囲で判定する
 * （内部向け v4 への到達を防ぐ）。
 */
function isBlockedIpv6Groups(g: number[], strict: boolean): boolean {
const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
if (g.every((n) => n === 0)) return true; // :: 未指定
if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1 ループバック
if (
(g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) ||
(g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)
) {
return isBlockedIpv4Octets([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff], strict);
}
if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 リンクローカル
if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ユニークローカル（プライベート）
if (!strict) return false;
if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 マルチキャスト
if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 破棄専用（予約）
if (g0 === 0x2001 && g1 === 0xdb8) return true; // 2001:db8::/32 文書用（予約）
return false;
}

/** 文字列が IP リテラル（v4 / v6）かどうか。 */
function isIpLiteral(s: string): boolean {
return parseIpv4Octets(s) !== null || parseIpv6Groups(s) !== null;
}

/**
 * IP 文字列が内部向けかの共通判定。strict は判定段（厳格／緩い）、
 * unparsable は IP として解釈できない文字列への戻り値。
 */
function isBlockedIp(ip: string, strict: boolean, unparsable: boolean): boolean {
const v4 = parseIpv4Octets(ip);
if (v4) return isBlockedIpv4Octets(v4, strict);
const g = parseIpv6Groups(ip);
if (g) return isBlockedIpv6Groups(g, strict);
return unparsable;
}

/**
 * IP リテラル文字列が内部向けか（URL に直接書かれた宛先向けの厳格な判定。
 * プライベート／ループバック／リンクローカル／予約済みの全範囲を遮断する）。
 */
function isBlockedIpAddress(ip: string): boolean {
return isBlockedIp(ip, true, false);
}

/**
 * 名前解決で得たアドレスが内部向けか（内部サービスへ到達し得る範囲だけを
 * 遮断する緩い段。理由は isBlockedIpv4Octets のコメント参照）。
 * IP として解釈できない解決結果は信用しない（遮断する）。
 */
function isBlockedResolvedAddress(ip: string): boolean {
return isBlockedIp(ip, false, true);
}

/** ホスト名の正規化: 小文字化と末尾ドットの除去。 */
function normalizeImageHost(hostname: string): string {
return hostname.toLowerCase().replace(/\.$/, "");
}

/** IPv6 リテラルの角括弧を外す（付いていなければそのまま）。 */
function stripIpv6Brackets(host: string): string {
return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * 名前ベースとリテラルIPだけでの遮断判定（名前解決はしない）。
 * localhost 系と .local（mDNS）は名前の時点で内部向けとみなす。
 */
function isBlockedImageHostname(hostname: string): boolean {
const host = normalizeImageHost(hostname);
if (host === "localhost" || host.endsWith(".localhost")) return true;
if (host.endsWith(".local")) return true;
return isBlockedIpAddress(stripIpv6Brackets(host));
}

/**
 * 画像取得先として許可できない宛先かどうか（内部アドレス遮断方式）。
 * ホストが IP リテラルならその範囲を検査する。ホスト名なら名前解決を行い
 * （解決自体はホスト側の privileged 経由）、解決先に内部向けアドレスが
 * 1件でも含まれれば遮断する。名前解決に失敗・超過した宛先も取得しない
 * （fail closed）。リダイレクト先も fetchImageBytesDetailed がホップごとに同じ
 * 判定を通す。
 */
async function isBlockedImageTarget(ctx: Ctx, hostname: string): Promise<boolean> {
const host = normalizeImageHost(hostname);
if (isBlockedImageHostname(host)) return true;
const bare = stripIpv6Brackets(host);
if (isIpLiteral(bare)) return false; // 公開IPリテラル（内部向けは上で遮断済み）
let resolved: { ok: boolean; addresses: string[] };
try {
resolved = await ctx.executePrivileged(privileged.resolveHostAddresses, { hostname: host });
} catch {
return true; // 解決の口自体が使えない場合も取得しない
}
if (!resolved.ok || !resolved.addresses.length) return true;
return resolved.addresses.some((a) => isBlockedResolvedAddress(a));
}

/** バイト列または文字列の sha256（16進64字）。分割転送の照合と
 * characters.image_sha256 の記録に使う。 */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 画像取得の失敗理由コード（PR #12 取り込み、2026-11-30）:
// challenge = アクセス制限（チャレンジ応答）/ http_status = HTTPエラー等 /
// timeout = 25秒タイムアウト / blocked_internal = 内部アドレス遮断 /
// too_large = 6MB上限超過 / invalid_image = 画像として検証できない /
// no_fetchable_url = 取得できるURLが無い。
export type ImageFetchFailReason =
  | "challenge"
  | "http_status"
  | "timeout"
  | "blocked_internal"
  | "too_large"
  | "invalid_image"
  | "no_fetchable_url";

type ImageFetchDetailed =
  | { ok: true; bytes: Uint8Array; mime: string }
  | { ok: false; reason: ImageFetchFailReason; detail: string };

type ExternalFetchDetailed =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: ImageFetchFailReason; detail: string };

/**
 * 公開URLからサーバ側でバイト列を取得する共通経路。内部アドレス遮断
 * （isBlockedImageTarget、リダイレクトのホップごと再判定）・手動
 * リダイレクト最大5ホップ・タイムアウト・サイズ上限は画像取得と
 * 同じ安全策。
 */
export async function fetchExternalBytesDetailed(
  ctx: Ctx,
  url: string,
  options: { maxBytes: number; accept: string; timeoutMs: number },
): Promise<ExternalFetchDetailed> {
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return { ok: false, reason: "no_fetchable_url", detail: "URLとして読み取れませんでした" };
  }
  const timeoutSec = Math.round(options.timeoutMs / 1000);
  try {
    let res: Response | null = null;
    for (let hop = 0; hop <= 5; hop++) {
      if (current.protocol !== "http:" && current.protocol !== "https:") {
        return { ok: false, reason: "no_fetchable_url", detail: `対応していないプロトコルです: ${current.protocol}` };
      }
      if (await isBlockedImageTarget(ctx, current.hostname)) {
        return { ok: false, reason: "blocked_internal", detail: `内部アドレスのため取得を遮断しました: ${current.hostname}` };
      }
      try {
        res = await fetch(current, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
            Accept: options.accept,
          },
          signal: AbortSignal.timeout(options.timeoutMs),
          redirect: "manual",
        });
      } catch (e) {
        if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
          return { ok: false, reason: "timeout", detail: `${timeoutSec}秒以内に応答がありませんでした` };
        }
        return { ok: false, reason: "http_status", detail: `取得に失敗しました: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return { ok: false, reason: "http_status", detail: `リダイレクト先がありませんでした (HTTP ${res.status})` };
        try {
          current = new URL(location, current);
        } catch {
          return { ok: false, reason: "no_fetchable_url", detail: "リダイレクト先をURLとして読み取れませんでした" };
        }
        res = null;
        continue;
      }
      break;
    }
    if (!res) return { ok: false, reason: "http_status", detail: "応答がありませんでした" };
    if (!res.ok) {
      const server = (res.headers.get("server") ?? "").toLowerCase();
      if (res.headers.get("cf-mitigated") === "challenge" || ((res.status === 403 || res.status === 503) && server.includes("cloudflare"))) {
        return { ok: false, reason: "challenge", detail: `アクセス制限（チャレンジ）が返されました (HTTP ${res.status})` };
      }
      return { ok: false, reason: "http_status", detail: `HTTP ${res.status}` };
    }
    const declared = Number(res.headers.get("content-length") || "0");
    if (declared > options.maxBytes) {
      return { ok: false, reason: "too_large", detail: `サイズ上限を超えています (Content-Length: ${declared})` };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > options.maxBytes) {
      return { ok: false, reason: "too_large", detail: `サイズ上限を超えています (${bytes.length} bytes)` };
    }
    if (!bytes.length) return { ok: false, reason: "invalid_image", detail: "空の応答でした" };
    return { ok: true, bytes };
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      return { ok: false, reason: "timeout", detail: "応答の読み取りが時間切れになりました" };
    }
    return { ok: false, reason: "http_status", detail: `取得に失敗しました: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * 画像URLからサーバ側で直接画像を取得する（理由コードと詳細を返す版）。
 * 仲介エージェントのテキスト経由（base64）だと大きな画像が途中で切れて
 * 壊れるため、バイト列はこの経路だけで運ぶ。取得先は http/https のみ。
 * ホストの許可リストは無く、公開ホストであれば取得対象にするが、
 * isBlockedImageTarget で内部アドレス（プライベート／ループバック／
 * リンクローカル／予約済み、ホスト名は名前解決の結果を含む）への取得を
 * 遮断する。リダイレクトも最大5ホップまで手動で追って各ホップで再判定
 * する。安全策（内部アドレス遮断・リダイレクトごとの再検証・25秒
 * タイムアウト・6MB上限・画像MIME検証）は従来通り。
 */
export async function fetchImageBytesDetailed(ctx: Ctx, url: string): Promise<ImageFetchDetailed> {
  const r = await fetchExternalBytesDetailed(ctx, url, {
    maxBytes: IMAGE_FETCH_MAX_BYTES,
    accept: "image/*",
    timeoutMs: 25_000,
  });
  if (!r.ok) return r;
  const mime = validImageMime(r.bytes);
  if (!mime) return { ok: false, reason: "invalid_image", detail: "画像として検証できませんでした（形式不明または途中で切れています）" };
  return { ok: true, bytes: r.bytes, mime };
}
