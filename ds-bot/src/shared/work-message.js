export const WORK_FILE_HINT = '\n\n[To return a result file, call the present tool. A Markdown path alone does not transfer a file.]'

export function workMessageText(text) {
  return text.endsWith(WORK_FILE_HINT) ? text.slice(0, -WORK_FILE_HINT.length) : text
}
