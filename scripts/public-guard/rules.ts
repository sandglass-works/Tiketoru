/**
 * public なリポジトリへ出してはいけない文字列の規則。走査テスト・git のフック・エージェントのフックが、すべてここを使う。
 *
 * 規則は2層:
 *   - 一般の規則（このファイル）: 形で見分けられるもの。鍵・アカウント ID・手元の絶対パス・メールアドレス。CI でも効く
 *   - 手元の語の一覧（`local.ts`）: 氏名・勤務先・非公開のリポジトリ名など、語そのものが公開できないもの。
 *     gitignore したファイルに置き、それがあるマシンでだけ上乗せする
 *
 * 乱雑さ（エントロピー）で広く拾わない。ハッシュや lockfile で誤検知し、「落ちたら除外を足す」運用になって検知が死ぬ。
 * 新しい外部サービスを使い始めたら、その鍵の接頭辞を `SECRET_PATTERNS` に足す。
 */

export interface Hit {
  /** 本文の中の位置（UTF-16 の添字）。 */
  readonly index: number;
  readonly match: string;
}

export interface Rule {
  /** 報告に出す名前。語そのものは入れない（手元の一覧の語を画面に出さないため）。 */
  readonly name: string;
  readonly find: (text: string) => Hit[];
}

/** 正規表現を規則にする。`g` を付けて全件を拾い、`accept` で個別に捨てる。 */
export function regexRule(name: string, re: RegExp, accept?: (m: RegExpExecArray) => boolean): Rule {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return {
    name,
    find(text) {
      const global = new RegExp(re.source, flags);
      const hits: Hit[] = [];
      for (const m of text.matchAll(global)) {
        if (accept && !accept(m as RegExpExecArray)) continue;
        hits.push({ index: m.index, match: m[0] });
      }
      return hits;
    },
  };
}

const hasDigit = (m: RegExpExecArray) => /[0-9]/.test(m[0]);

/** 形の決まった鍵。`hasDigit` は英字だけの長い綴り（見本や英文）を捨てる。 */
const SECRET_RULES: readonly Rule[] = [
  regexRule("Anthropic / OpenAI の API キー", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/, hasDigit),
  regexRule("GitHub のトークン", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/, hasDigit),
  regexRule("AWS のアクセスキー", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/),
  regexRule("Slack のトークン", /\bxox[abprs]-[A-Za-z0-9-]{12,}/),
  regexRule("Google の API キー", /\bAIza[0-9A-Za-z_-]{35}\b/),
  regexRule("Stripe の秘密鍵", /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/),
  regexRule("Stripe の Webhook 署名鍵", /\bwhsec_[0-9A-Za-z]{24,}/),
  regexRule("秘密鍵のブロック", /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/),
  // 鍵ではないが、どのアカウントで動かしているかを公開してしまう。値は手元の .env に置く。
  // 32桁の16進はハッシュにも多いので、アカウント ID を入れる名前に続くものだけを拾う。
  regexRule(
    "Cloudflare のアカウント ID",
    /\b(?:CLOUDFLARE_ACCOUNT_ID\s*[=:]\s*["']?|accountId\s*:\s*["']|"?account_id"?\s*[=:]\s*["'])[0-9a-f]{32}\b/,
  ),
  // 接続文字列のパスワード部。12文字以上で英字と数字が混ざるもの（生成された実物）だけを拾う。
  regexRule(
    "接続文字列のパスワード",
    /(?:postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?):\/\/[^\s:@/]+:([^\s:@/]{12,})@/,
    (m) => {
      const value = m[1] ?? "";
      return !/[${}<>]/.test(value) && /[A-Za-z]/.test(value) && /[0-9]/.test(value);
    },
  ),
];

/**
 * 手元のマシンの絶対パス（ユーザー名の入ったホーム）と、ホームの下のフォルダ構成。
 * ユーザー名の位置を `...` にした説明文（`/Users/...`）と、道具の標準の置き場（`~/.claude`・`~/Library`）は許す。
 */
const LOCAL_PATH_RULES: readonly Rule[] = [
  regexRule("手元の絶対パス", /(?<![\w./~-])\/(?:Users|home)\/[A-Za-z0-9_-][A-Za-z0-9._-]*|(?<!\w)[A-Za-z]:\\Users\\/),
  regexRule("ホームの下のフォルダ構成", /(?<![\w~])~\/(?!Library(?![\w.-]))[A-Za-z0-9][\w.-]*/),
];

/** 例示用に予約されたドメイン（RFC 2606）と、手元の宛先。 */
const ALLOWED_EMAIL_DOMAINS = /^(?:(?:[a-z0-9-]+\.)*example\.(?:com|org|net)|localhost)$/i;
/** 誰のものでもない、道具が書く宛先。コミットの共著者の行・SSH の URL に出る。 */
const ALLOWED_EMAILS = new Set(["noreply@anthropic.com", "noreply@github.com", "git@github.com"]);

const EMAIL_RULE = regexRule(
  "メールアドレス",
  /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/,
  (m) => !ALLOWED_EMAIL_DOMAINS.test(m[1] ?? "") && !ALLOWED_EMAILS.has(m[0].toLowerCase()),
);

/** 一般の規則（リポジトリに入っていて、CI でも効く）。 */
export const GENERIC_RULES: readonly Rule[] = [...SECRET_RULES, ...LOCAL_PATH_RULES, EMAIL_RULE];

/** コミットの作者として許すメールアドレス（GitHub の noreply）。実在の宛先が履歴に残らないようにする。 */
export function isNoreplyAuthor(email: string): boolean {
  return /^(?:\d+\+)?[A-Za-z0-9-]+@users\.noreply\.github\.com$/i.test(email) || email === "noreply@github.com";
}
