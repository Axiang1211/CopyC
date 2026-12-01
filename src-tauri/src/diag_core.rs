//! 錯誤回報的共用部分（電腦版與 Android 版都用這份原始碼，Android 用 #[path] 引入）：
//! - 日誌：記在記憶體（最後幾百行）與一個會自動換新的檔案；只記操作步驟與錯誤，不記剪貼簿內容、檔名或 email。
//! - 詢問頻率：同一種錯誤一天最多問兩次。
//! - 上傳：送到官網的 /api/report（見 worker/reports.js 與 docs/error-reports.md）。
//! - 當機：panic 時把訊息與日誌存檔，下次開啟時再詢問要不要回報。

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const REPORT_URL: &str = "https://www.copyc.app.dreamsworld.top/api/report";
/// 記憶體裡保留的日誌行數；報告附上最後這麼多行
const RING_LINES: usize = 400;
pub const REPORT_LINES: usize = 200;
/// 日誌檔超過這個大小就換新（舊的留一份 .old）
const FILE_MAX: u64 = 512 * 1024;
/// 同一種錯誤一天最多詢問幾次；之後照設定處理（自動匿名上傳或不上傳）
pub const PROMPTS_PER_DAY: u32 = 2;
/// 同一種錯誤一天最多自動匿名上傳幾次（一直重複發生的錯誤不用每次都送）
pub const UPLOADS_PER_DAY: u32 = 5;
/// 詢問後這麼久沒回答，就當作選了「不用」
pub const ANSWER_WAIT: Duration = Duration::from_secs(10 * 60);

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 毫秒 → 「2026-12-01 10:00:05Z」（UTC）。
pub fn utc(ms: u64) -> String {
    let secs = ms / 1000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // 1970-01-01 起算的日數 → 年月日（Howard Hinnant 的演算法）
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// 日誌裡不留 email：任何像 email 的字都換成 <email>。
pub fn scrub(text: &str) -> String {
    text.split_inclusive(|c: char| c.is_whitespace())
        .map(|word| {
            let core = word.trim_end();
            let at = core.find('@');
            match at {
                Some(i) if i > 0 && core[i + 1..].contains('.') => format!("<email>{}", &word[core.len()..]),
                _ => word.to_string(),
            }
        })
        .collect()
}

pub struct Log {
    ring: Mutex<VecDeque<String>>,
    file: Mutex<Option<PathBuf>>,
}

impl Default for Log {
    fn default() -> Self {
        Log { ring: Mutex::new(VecDeque::with_capacity(RING_LINES)), file: Mutex::new(None) }
    }
}

impl Log {
    /// 開始寫進檔案（App 啟動、知道資料夾之後呼叫）。
    pub fn set_file(&self, path: PathBuf) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        *self.file.lock() = Some(path);
    }

    /// 記一行：「時間 [區塊] 訊息」。
    pub fn push(&self, area: &str, message: &str) {
        let line = format!("{} [{area}] {}", utc(now_ms()), scrub(message).replace('\n', " "));
        {
            let mut ring = self.ring.lock();
            if ring.len() == RING_LINES {
                ring.pop_front();
            }
            ring.push_back(line.clone());
        }
        let Some(path) = self.file.lock().clone() else { return };
        if std::fs::metadata(&path).is_ok_and(|m| m.len() > FILE_MAX) {
            let _ = std::fs::rename(&path, path.with_extension("old.log"));
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{line}");
        }
    }

    /// 最後 n 行。
    pub fn tail(&self, n: usize) -> String {
        let ring = self.ring.lock();
        let skip = ring.len().saturating_sub(n);
        ring.iter().skip(skip).cloned().collect::<Vec<_>>().join("\n")
    }
}

/// 同一種錯誤每天最多 limit 次（詢問或自動上傳）。
pub struct Limiter {
    limit: u32,
    asked: Mutex<HashMap<String, (u64, u32)>>,
}

impl Default for Limiter {
    fn default() -> Self {
        Limiter::new(PROMPTS_PER_DAY)
    }
}

impl Limiter {
    pub fn new(limit: u32) -> Self {
        Limiter { limit, asked: Mutex::new(HashMap::new()) }
    }

    /// 這次可以詢問就回傳 true（同時記一次）。
    pub fn allow(&self, sig: &str, now: u64) -> bool {
        let day = now / 86_400_000;
        let mut asked = self.asked.lock();
        let entry = asked.entry(sig.to_string()).or_insert((day, 0));
        if entry.0 != day {
            *entry = (day, 0);
        }
        if entry.1 >= self.limit {
            return false;
        }
        entry.1 += 1;
        true
    }
}

/// 發生了什麼問題（還沒決定要不要上傳）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    /// crash／sync／transfer／ble／lan／update／other／manual
    pub kind: String,
    /// 錯誤代碼，例如 ble.connect
    pub code: String,
    pub message: String,
    /// 發生當下的日誌
    #[serde(default)]
    pub log: String,
    pub at: u64,
}

impl Problem {
    pub fn new(kind: &str, code: &str, message: &str, log: String) -> Self {
        Problem {
            kind: kind.to_string(),
            code: clean_code(code),
            message: scrub(message).chars().take(500).collect(),
            log,
            at: now_ms(),
        }
    }

    /// 同一種錯誤（用來限制詢問次數）。
    pub fn sig(&self) -> String {
        format!("{}|{}", self.kind, self.code)
    }
}

/// 代碼只能用小寫英數與 ._-（伺服器的規則），最多 64 字。
pub fn clean_code(code: &str) -> String {
    let out: String = code
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' })
        .take(64)
        .collect();
    let out = out.trim_start_matches(['.', '_', '-']).to_string();
    if out.is_empty() { "unknown".into() } else { out }
}

/// 「connect: timeout」→「ble.connect」：取錯誤訊息冒號前的第一個字當步驟。
pub fn code_from(prefix: &str, message: &str) -> String {
    let step = message.split([':', ' ']).next().unwrap_or("").trim();
    if step.is_empty() { clean_code(prefix) } else { clean_code(&format!("{prefix}.{step}")) }
}

/// 送到伺服器的報告（欄位見 docs/error-reports.md）。
#[derive(Debug, Serialize)]
pub struct Payload<'a> {
    pub v: u32,
    pub platform: &'a str,
    pub kind: &'a str,
    pub code: &'a str,
    pub device: &'a str,
    pub version: &'a str,
    pub os: &'a str,
    pub message: &'a str,
    pub log: &'a str,
    pub description: &'a str,
    pub email: &'a str,
    pub lang: &'a str,
}

/// 這台裝置的資料（每個平台自己填）。
pub struct Context<'a> {
    pub platform: &'a str,
    pub device: &'a str,
    pub version: &'a str,
    pub os: &'a str,
    pub lang: &'a str,
}

/// 上傳一則報告。email 是空字串就是匿名。
pub async fn upload(http: &reqwest::Client, ctx: &Context<'_>, p: &Problem, description: &str, email: &str) -> Result<(), String> {
    let device = if ctx.device.len() == 16 && ctx.device.chars().all(|c| c.is_ascii_hexdigit()) {
        ctx.device.to_ascii_lowercase()
    } else {
        "0000000000000000".to_string()
    };
    let log = p.log.chars().rev().take(60_000).collect::<Vec<_>>().into_iter().rev().collect::<String>();
    let body = Payload {
        v: 1,
        platform: ctx.platform,
        kind: &p.kind,
        code: &p.code,
        device: &device,
        version: ctx.version,
        os: ctx.os,
        message: &p.message,
        log: &log,
        description: description.trim(),
        email: email.trim(),
        lang: ctx.lang,
    };
    let res = http
        .post(REPORT_URL)
        .timeout(Duration::from_secs(30))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("network: {e}"))?;
    if res.status().is_success() { Ok(()) } else { Err(format!("http {}", res.status().as_u16())) }
}

/* ---------------- 當機 ---------------- */

/// 程式位置 → 固定的短代碼（同一個地方的 panic 合併成一個問題）。
pub fn panic_code(location: &str) -> String {
    // FNV-1a
    let mut h: u32 = 0x811c_9dc5;
    for b in location.bytes() {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("panic.{h:08x}")
}

/// panic hook 裡呼叫：把這次的當機存成檔案，下次開啟時再詢問。
pub fn write_crash(path: &Path, info: &std::panic::PanicHookInfo<'_>, log: &Log) {
    let location = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
    let message = info
        .payload()
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| info.payload().downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".into());
    log.push("crash", &format!("{message} at {location}"));
    let problem = Problem::new("crash", &panic_code(&location), &format!("{message} ({location})"), log.tail(REPORT_LINES));
    if let Ok(json) = serde_json::to_vec(&problem) {
        let _ = std::fs::write(path, json);
    }
}

/// 上次執行時當機留下的紀錄（讀完就刪掉）。
pub fn take_crash(path: &Path) -> Option<Problem> {
    let raw = std::fs::read(path).ok()?;
    let _ = std::fs::remove_file(path);
    serde_json::from_slice(&raw).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_formats_dates() {
        assert_eq!(utc(0), "1970-01-01 00:00:00Z");
        assert_eq!(utc(1_796_159_794_940), "2026-12-01 21:16:34Z");
        assert_eq!(utc(951_782_400_000), "2000-02-29 00:00:00Z");
    }

    #[test]
    fn emails_are_scrubbed() {
        assert_eq!(scrub("signed in as a.b@gmail.com ok"), "signed in as <email> ok");
        assert_eq!(scrub("price @ 5"), "price @ 5");
        assert_eq!(scrub("no email here"), "no email here");
    }

    #[test]
    fn log_keeps_the_last_lines() {
        let log = Log::default();
        for i in 0..500 {
            log.push("t", &format!("line {i}"));
        }
        let tail = log.tail(3);
        assert!(tail.ends_with("[t] line 499"));
        assert_eq!(tail.lines().count(), 3);
        assert_eq!(log.tail(10_000).lines().count(), RING_LINES);
    }

    #[test]
    fn at_most_two_prompts_a_day_per_problem() {
        let l = Limiter::default();
        let day = 20_000 * 86_400_000;
        assert!(l.allow("ble|ble.connect", day));
        assert!(l.allow("ble|ble.connect", day + 1));
        assert!(!l.allow("ble|ble.connect", day + 2));
        assert!(l.allow("sync|sync.relay", day + 3));
        assert!(l.allow("ble|ble.connect", day + 86_400_000));
    }

    #[test]
    fn codes_follow_the_server_rules() {
        assert_eq!(code_from("ble", "connect: timeout"), "ble.connect");
        assert_eq!(code_from("ble", "hello: no answer from the phone"), "ble.hello");
        assert_eq!(code_from("ble", ""), "ble");
        assert_eq!(clean_code("Transfer.LAN/Disk Full"), "transfer.lan-disk-full");
        assert_eq!(clean_code("..."), "unknown");
        assert_eq!(panic_code("src/a.rs:10"), panic_code("src/a.rs:10"));
        assert_ne!(panic_code("src/a.rs:10"), panic_code("src/a.rs:11"));
        assert!(panic_code("x").starts_with("panic.") && panic_code("x").len() == 14);
    }
}
