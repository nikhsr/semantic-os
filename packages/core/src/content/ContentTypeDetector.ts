import type { ContentType } from '../types.js'

const JSON_RE = /^\s*[{\[]/
const JSON_KEY_RE = /"(?:type|data|id|name|status)":/
const CODE_RE = /```|(?:^|\n)\s*(?:def |class |function |import |const |let |var |return |async |await )/m
const LOG_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/
const LOG_LEVEL_RE = /\b(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL)\b/
const LOG_STACK_RE = /\bat \w[\w.]+\(/
const MARKDOWN_HEADING_RE = /^#{1,6} /m
const MARKDOWN_LINK_RE = /\[.+?\]\(.+?\)/
const IMAGE_RE = /\b(?:image|photo|picture|diagram|screenshot|chart|graph|figure|png|jpg|jpeg|svg)\b/i

export function detectContentType(text: string): ContentType {
  const isJson = JSON_RE.test(text.trimStart()) || JSON_KEY_RE.test(text)
  const isCode = CODE_RE.test(text)
  const isLog = LOG_TIMESTAMP_RE.test(text) || (LOG_LEVEL_RE.test(text) && LOG_STACK_RE.test(text))
  const isMarkdown = MARKDOWN_HEADING_RE.test(text) || MARKDOWN_LINK_RE.test(text)
  const isImage = IMAGE_RE.test(text)

  const count = [isJson, isCode, isLog, isMarkdown, isImage].filter(Boolean).length
  if (count === 0) return 'text'
  if (count > 1) return 'mixed'
  if (isJson) return 'json'
  if (isCode) return 'code'
  if (isLog) return 'log'
  if (isMarkdown) return 'markdown'
  return 'image'
}

const ERROR_CLASS_RE = /\b(?:Error|Exception|TypeError|SyntaxError|ReferenceError|ValueError|RuntimeError|AttributeError|KeyError|IndexError|ImportError|OSError|IOError|PermissionError|TimeoutError)\b/
const TRACEBACK_RE = /Traceback \(most recent call last\)|at [\w$.]+\s*\(.+:\d+\)/
const STATUS_RE = /\bstatus(?:Code)?\s*[=:]\s*[45]\d{2}\b/i
const FATAL_RE = /\b(?:FAILED|CRITICAL|fatal error|segfault|core dump|panic:|SIGSEGV)\b/i

export function detectHasErrors(response: string): boolean {
  return (
    ERROR_CLASS_RE.test(response) ||
    TRACEBACK_RE.test(response) ||
    STATUS_RE.test(response) ||
    FATAL_RE.test(response)
  )
}
