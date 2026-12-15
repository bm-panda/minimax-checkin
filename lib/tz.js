// lib/tz.js — 统一按北京时间算「今天」
//
// MiniMax 签到服务按 timezone_id 判断日期，统一传 Asia/Shanghai，
// 避免本机在海外时区时晚上跨天错一天。

export const CHECKIN_TZ = 'Asia/Shanghai'

const DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: CHECKIN_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** 北京时间的日期 YYYY-MM-DD */
export function beijingDayKey(date = new Date()) {
  try {
    return DAY_FMT.format(date)
  } catch {
    return new Date(date).toISOString().slice(0, 10)
  }
}
