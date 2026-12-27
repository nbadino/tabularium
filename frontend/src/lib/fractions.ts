/**
 * Typed fractions → typographic fractions: "8 1/8" becomes "8⅛".
 *
 * The corpus and the model write fractions as a single character; a transcription that mixes
 * "1/8" and "⅛" teaches two forms for the same thing. Where the character does not exist
 * (twentieths: "13 12/20", tons and cwt) the fraction is composed in superscript/subscript:
 * "13¹²⁄₂₀". Without an integer part only a known glyph is converted: "12/20" alone, or a date
 * "1/2/1909", stay as they are. The arithmetic checks
 * (`backend/app/services/table_checks.py::number`) read all the forms.
 */
const GLYPHS: Record<string, string> = {
  '1/2': '½',
  '1/4': '¼',
  '3/4': '¾',
  '1/3': '⅓',
  '2/3': '⅔',
  '1/5': '⅕',
  '1/8': '⅛',
  '3/8': '⅜',
  '5/8': '⅝',
  '7/8': '⅞',
}

const SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹'
const SUB = '₀₁₂₃₄₅₆₇₈₉'
const digits = (n: string, set: string) => n.replace(/\d/g, (d) => set[Number(d)])

export function toFractionGlyphs(text: string): string {
  return text.replace(
    /(?<![\d/])(?:(\d[\d,.]*)[  ]+)?(\d+)\/(\d+)(?![\d/])/g,
    (match, whole: string | undefined, num: string, den: string) => {
      const glyph = GLYPHS[`${num}/${den}`]
      if (glyph) return `${whole ?? ''}${glyph}`
      if (!whole || Number(den) === 0) return match
      return `${whole}${digits(num, SUP)}⁄${digits(den, SUB)}`
    },
  )
}
