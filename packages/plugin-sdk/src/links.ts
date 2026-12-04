/**
 * The address of a link in somebody's document.
 *
 * It comes from the file, which is to say from anybody. What is opened and how it
 * is shown to a person is the same in every kind of document, so it is said once.
 */

/** Longer than any address somebody means to be followed. A page of links each a
 *  few hundred thousand characters long held the window for seconds per zoom. */
export const MAX_URL = 2048;

/**
 * Whether a click may take the person there: `https`, and nothing in front of
 * the host. `https://github.com@evil.example/` leads to evil.example, and the
 * part before the `@` is there to be read as the site. Rust refuses it as well
 * (`trust::link`); in a browser this is the only place that does.
 */
export function opensOutside(url: string): boolean {
  try {
    const { protocol, username, password } = new URL(url);
    return protocol === 'https:' && !username && !password;
  } catch {
    return false;
  }
}

/**
 * An address as it will be followed, and not as it is written. A browser takes line
 * breaks out of it, turns letters of another alphabet into `xn--…` and a mark that
 * turns the text round into `%E2%80%AE`; written, each of those can show one site and
 * lead to another. What is no address stays as it is.
 */
export function readUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/** An address as it is shown to a person: the site first, and a cut that says it is one. */
export function describeUrl(url: string): string {
  // What cannot be seen, or turns the rest round, is not shown either.
  const short = (url.length > 160 ? `${url.slice(0, 160)}…` : url).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
  try {
    const { host } = new URL(url);
    return host ? `${host} — ${short}` : short;
  } catch {
    return short;
  }
}
