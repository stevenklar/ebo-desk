//! Robot video via the Agora Native SDK (through `native/agora_shim.cpp`).
//! Decoded I420 frames -> JPEG -> sent to the web UI over a Tauri channel.

use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
use std::ffi::{c_char, c_int, c_uint, c_void, CStr, CString};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, InvokeResponseBody};

type FrameCb = extern "C" fn(*mut c_void, c_uint, c_int, c_int, *const u8, c_int, *const u8, c_int, *const u8, c_int);
type EventCb = extern "C" fn(*mut c_void, *const c_char);

extern "C" {
    fn ebo_rtc_start(
        app_id: *const c_char,
        token: *const c_char,
        channel: *const c_char,
        uid: c_uint,
        log_path: *const c_char,
        on_frame: FrameCb,
        on_event: EventCb,
        ud: *mut c_void,
        err: *mut c_int,
    ) -> *mut c_void;
    fn ebo_rtc_listen(h: *mut c_void, on: c_int);
    fn ebo_rtc_talk(h: *mut c_void, on: c_int) -> c_int;
    fn ebo_rtc_play(h: *mut c_void, path: *const c_char, volume: c_int) -> c_int;
    fn ebo_rtc_play_stop(h: *mut c_void) -> c_int;
    fn ebo_rtc_record_start(h: *mut c_void, robot_uid: c_uint, path: *const c_char) -> c_int;
    fn ebo_rtc_record_stop(h: *mut c_void) -> c_int;
    fn ebo_rtc_stop(h: *mut c_void);
}

/// One tightly packed I420 frame.
struct Frame {
    w: usize,
    h: usize,
    y: Vec<u8>,
    u: Vec<u8>,
    v: Vec<u8>,
}

struct Ctx {
    slot: Mutex<Option<Frame>>,
    cv: Condvar,
    stop: AtomicBool,
    events: Channel<String>,
    /// Newest JPEG, for "save photo".
    last_jpeg: Mutex<Option<Vec<u8>>>,
}

pub struct Session {
    handle: usize,
    ctx: Arc<Ctx>,
    ud: usize,
    worker: Option<std::thread::JoinHandle<()>>,
}

unsafe fn pack(src: *const u8, stride: usize, w: usize, h: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(w * h);
    for row in 0..h {
        out.extend_from_slice(std::slice::from_raw_parts(src.add(row * stride), w));
    }
    out
}

extern "C" fn on_frame(
    ud: *mut c_void,
    _uid: c_uint,
    w: c_int,
    h: c_int,
    y: *const u8,
    ys: c_int,
    u: *const u8,
    us: c_int,
    v: *const u8,
    vs: c_int,
) {
    let ctx = unsafe { &*(ud as *const Ctx) };
    if ctx.stop.load(Ordering::Relaxed) || w <= 0 || h <= 0 {
        return;
    }
    let (w, h) = (w as usize, h as usize);
    let (cw, ch) = ((w + 1) / 2, (h + 1) / 2);
    let f = unsafe {
        Frame {
            w,
            h,
            y: pack(y, ys as usize, w, h),
            u: pack(u, us as usize, cw, ch),
            v: pack(v, vs as usize, cw, ch),
        }
    };
    *ctx.slot.lock().unwrap() = Some(f);
    ctx.cv.notify_one();
}

extern "C" fn on_event(ud: *mut c_void, msg: *const c_char) {
    let ctx = unsafe { &*(ud as *const Ctx) };
    let s = unsafe { CStr::from_ptr(msg) }.to_string_lossy().into_owned();
    let _ = ctx.events.send(s);
}

fn encode(f: &Frame) -> Option<Vec<u8>> {
    // Interleave to full-resolution YCbCr (nearest chroma); the encoder subsamples to 4:2:0 again.
    let cw = (f.w + 1) / 2;
    let mut px = Vec::with_capacity(f.w * f.h * 3);
    for row in 0..f.h {
        let crow = (row / 2) * cw;
        for col in 0..f.w {
            px.push(f.y[row * f.w + col]);
            px.push(f.u[crow + col / 2]);
            px.push(f.v[crow + col / 2]);
        }
    }
    let mut out = Vec::new();
    let mut enc = Encoder::new(&mut out, 80);
    enc.set_sampling_factor(SamplingFactor::R_4_2_0);
    enc.encode(&px, f.w as u16, f.h as u16, ColorType::Ycbcr).ok()?;
    Some(out)
}

pub fn start(
    app_id: &str,
    token: &str,
    channel: &str,
    uid: u32,
    log_path: &str,
    frames: Channel<InvokeResponseBody>,
    events: Channel<String>,
) -> Result<Session, String> {
    let ctx = Arc::new(Ctx { slot: Mutex::new(None), cv: Condvar::new(), stop: AtomicBool::new(false), events, last_jpeg: Mutex::new(None) });

    // Worker: newest frame -> JPEG -> UI, at most ~25 fps.
    let wctx = ctx.clone();
    let worker = std::thread::spawn(move || {
        let mut last = Instant::now() - Duration::from_secs(1);
        loop {
            let f = {
                let mut g = wctx.slot.lock().unwrap();
                while g.is_none() && !wctx.stop.load(Ordering::Relaxed) {
                    g = wctx.cv.wait_timeout(g, Duration::from_millis(500)).unwrap().0;
                }
                if wctx.stop.load(Ordering::Relaxed) {
                    return;
                }
                g.take()
            };
            let Some(f) = f else { continue };
            let since = last.elapsed();
            if since < Duration::from_millis(40) {
                std::thread::sleep(Duration::from_millis(40) - since);
            }
            last = Instant::now();
            if let Some(jpg) = encode(&f) {
                *wctx.last_jpeg.lock().unwrap() = Some(jpg.clone());
                if frames.send(InvokeResponseBody::Raw(jpg)).is_err() {
                    return;
                }
            }
        }
    });

    let c = |s: &str| CString::new(s).map_err(|e| e.to_string());
    let (a, t, ch, lp) = (c(app_id)?, c(token)?, c(channel)?, c(log_path)?);
    let ud = Arc::into_raw(ctx.clone()) as *mut c_void;
    let mut err: c_int = 0;
    let h = unsafe { ebo_rtc_start(a.as_ptr(), t.as_ptr(), ch.as_ptr(), uid, lp.as_ptr(), on_frame, on_event, ud, &mut err) };
    let mut s = Session { handle: h as usize, ctx, ud: ud as usize, worker: Some(worker) };
    if h.is_null() {
        s.handle = 0;
        drop(s);
        return Err(format!("Agora video start failed (code {err})"));
    }
    Ok(s)
}

impl Session {
    pub fn talk(&self, on: bool) -> Result<(), String> {
        if self.handle == 0 {
            return Err("video not running".into());
        }
        match unsafe { ebo_rtc_talk(self.handle as *mut c_void, on as c_int) } {
            0 => Ok(()),
            e => Err(format!("talk failed (code {e})")),
        }
    }

    pub fn play(&self, path: &str, volume: i32) -> Result<(), String> {
        if self.handle == 0 {
            return Err("video not running".into());
        }
        let p = CString::new(path).map_err(|e| e.to_string())?;
        match unsafe { ebo_rtc_play(self.handle as *mut c_void, p.as_ptr(), volume.clamp(0, 100)) } {
            0 => Ok(()),
            e => Err(format!("play failed (code {e})")),
        }
    }

    pub fn record_start(&self, robot_uid: u32, path: &str) -> Result<(), String> {
        if self.handle == 0 {
            return Err("video not running".into());
        }
        let p = CString::new(path).map_err(|e| e.to_string())?;
        match unsafe { ebo_rtc_record_start(self.handle as *mut c_void, robot_uid, p.as_ptr()) } {
            0 => Ok(()),
            -2 => Err("already recording".into()),
            e => Err(format!("recording failed (code {e})")),
        }
    }

    pub fn record_stop(&self) {
        if self.handle != 0 {
            unsafe { ebo_rtc_record_stop(self.handle as *mut c_void) };
        }
    }

    pub fn play_stop(&self) {
        if self.handle != 0 {
            unsafe { ebo_rtc_play_stop(self.handle as *mut c_void) };
        }
    }

    pub fn last_jpeg(&self) -> Option<Vec<u8>> {
        self.ctx.last_jpeg.lock().unwrap().clone()
    }

    pub fn listen(&self, on: bool) {
        if self.handle != 0 {
            unsafe { ebo_rtc_listen(self.handle as *mut c_void, on as c_int) };
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.ctx.stop.store(true, Ordering::Relaxed);
        if self.handle != 0 {
            unsafe { ebo_rtc_stop(self.handle as *mut c_void) };
        }
        self.ctx.cv.notify_all();
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
        // The SDK is released, so no callback can still use `ud`.
        unsafe { drop(Arc::from_raw(self.ud as *const Ctx)) };
    }
}
