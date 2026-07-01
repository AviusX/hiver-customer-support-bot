/**
 * Email cleaning for support-thread ingestion.
 *
 * Raw Gmail-style exports re-quote the entire prior thread on every reply and
 * append CSAT surveys + signatures. If we embedded that as-is, every chunk would
 * be inflated 5-10x with duplicated text and the model would learn to hallucinate
 * feedback links and signatures. This module extracts only the *net-new content*
 * of a single message.
 */

/** Markers that indicate the start of a quoted prior message. */
const QUOTE_MARKERS: RegExp[] = [
  // Gmail English: "On Thu, Feb 26 ... wrote:"
  /^\s*On\s[\s\S]{0,300}?\bwrote:\s*$/m,
  // Gmail Portuguese: "Em qua., 11 de fev. ... escreveu:"
  /^\s*Em\s[\s\S]{0,300}?\bescreveu:\s*$/m,
  // Outlook style
  /^-{2,}\s*Original Message\s*-{2,}/m,
  /^\s*From:\s.+$/m,
  // Any quoted line
  /^>.*$/m,
];

/** Footer/boilerplate blocks to remove even when they precede the quote. */
const FOOTER_MARKERS: RegExp[] = [
  // CSAT survey block: everything from here on is boilerplate.
  /How satisfied are you with our service\?[\s\S]*/i,
  /Not satisfied\s*Okay\s*Satisfied[\s\S]*/i,
];

/** Sign-off block: strip a trailing "Thanks, <name> ... Hiver Support" signature. */
const SIGNATURE_MARKER =
  /\n\s*(?:Thanks|Thank you|Regards|Best regards|Best|Cheers|Warm regards|Kind regards)[,!.]?\s*\n[\s\S]{0,250}?Hiver Support[\s\S]*/i;

/** A looser catch for a trailing "| Hiver Support" advisor line. */
const ADVISOR_LINE = /\n[^\n]*\|\s*Hiver Support[^\n]*/gi;

/**
 * Return only the net-new content of a single raw email body:
 * quote chain removed, CSAT/footer/signature stripped, whitespace normalized.
 */
export function cleanEmailText(raw: string): string {
  if (!raw) return "";
  let text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  // 1. Truncate at the earliest quote marker.
  let cutAt = text.length;
  for (const re of QUOTE_MARKERS) {
    const m = re.exec(text);
    if (m && m.index < cutAt) cutAt = m.index;
  }
  text = text.slice(0, cutAt);

  // 2. Remove CSAT / survey footers.
  for (const re of FOOTER_MARKERS) {
    text = text.replace(re, "");
  }

  // 3. Remove signature block.
  text = text.replace(SIGNATURE_MARKER, "");
  text = text.replace(ADVISOR_LINE, "");

  // 4. Normalize whitespace: collapse 3+ blank lines, trim trailing spaces.
  text = text
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}
