/**
 * The one address normalizer for admission, magic links and setup (requirement).
 *
 * Auth.js's default normalizer and the previous local overrides accepted
 * quoted local parts, multiple `@` characters and comma-joined addresses,
 * which lets an address on an allowed domain parse into a different mailbox
 * downstream. This function is deliberately stricter than RFC 5322: the
 * portal only accepts plain printable-ASCII addresses.
 *
 * Returns `null` for anything it refuses; callers decide whether that is a
 * neutral refusal or a form error.
 */

/** RFC 5321 forward-path limit. */
export const MAX_EMAIL_LENGTH = 254;

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const FORBIDDEN_EMAIL_CHARACTERS = /["',;]/;
const DOMAIN_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Code points that NFKC would turn into a second, valid-looking `@`. */
const AT_SIGN_EQUIVALENTS = /[\uFF20\uFE6B]/;

export function normalizeEmail(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;

  // Reject the homoglyph before NFKC: normalization would otherwise turn a
  // single fullwidth `@` into a perfectly valid ASCII address.
  if (AT_SIGN_EQUIVALENTS.test(value)) return null;

  const email = value.normalize("NFKC").trim().toLowerCase();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return null;

  // NFKC turns other homoglyphs (fullwidth quotes, commas, semicolons) into
  // their ASCII forms, which the checks below then refuse. Rejecting every
  // non-printable-ASCII code unit also rejects whitespace, control characters
  // and non-ASCII local parts or domains.
  if (!PRINTABLE_ASCII.test(email)) return null;
  if (FORBIDDEN_EMAIL_CHARACTERS.test(email)) return null;

  const at = email.indexOf("@");
  if (at < 1) return null;
  if (at !== email.lastIndexOf("@")) return null;
  if (at === email.length - 1) return null;
  if (!DOMAIN_PATTERN.test(email.slice(at + 1))) return null;

  return email;
}

/** The domain of an address, after the same strict normalization. */
export function emailDomain(value: string | null | undefined): string | null {
  const email = normalizeEmail(value);
  if (!email) return null;
  return email.slice(email.indexOf("@") + 1);
}
