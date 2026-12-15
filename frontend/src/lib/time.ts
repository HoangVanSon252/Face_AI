/**
 * Every timestamp from the API is UTC. The backend sends it with a trailing "Z";
 * a value without an offset is still UTC (older rows, other services), never
 * local time — `new Date('2026-12-15T09:14:33')` would read it as local and show
 * it 7 hours early in Vietnam. Parse server times only through here.
 */
const HAS_OFFSET = /(?:[zZ]|[+-]\d\d:?\d\d)$/

export const parseServerDate = (value: string): Date =>
  new Date(HAS_OFFSET.test(value) || !value.includes('T') ? value : `${value}Z`)

const fmt = (value: string | null | undefined, options: Intl.DateTimeFormatOptions, empty = '') =>
  value ? parseServerDate(value).toLocaleString('vi-VN', options) : empty

/** 23:14 */
export const formatHm = (value?: string | null, empty = '') =>
  fmt(value, { hour: '2-digit', minute: '2-digit', hour12: false }, empty)

/** 23:14:33 */
export const formatHms = (value?: string | null, empty = '') =>
  fmt(value, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }, empty)

/** 15/12/2026 */
export const formatDate = (value?: string | null, empty = '') =>
  fmt(value, { day: '2-digit', month: '2-digit', year: 'numeric' }, empty)

/** 23:14 15/12/2026 */
export const formatDateTime = (value?: string | null, empty = '') =>
  fmt(value, { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric', hour12: false }, empty)
