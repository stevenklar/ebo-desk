// Small C bridge over the Agora Native SDK (C++), so Rust can join the robot's
// RTC channel and receive decoded video frames (I420). The robot streams H.265;
// the native SDK decodes it (the WebView could not).
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <cstdint>

#include "IAgoraRtcEngine.h"
#include "IAgoraMediaEngine.h"

using namespace agora;
using namespace agora::rtc;
using namespace agora::media;

extern "C" {
typedef void (*ebo_frame_cb)(void* ud, unsigned int uid, int w, int h,
                             const uint8_t* y, int ys, const uint8_t* u, int us,
                             const uint8_t* v, int vs);
typedef void (*ebo_event_cb)(void* ud, const char* msg);
}

namespace {

struct Ctx;

class FrameObs : public IVideoFrameObserver {
 public:
  Ctx* ctx = nullptr;
  bool onCaptureVideoFrame(VIDEO_SOURCE_TYPE, VideoFrame&) override { return true; }
  bool onPreEncodeVideoFrame(VIDEO_SOURCE_TYPE, VideoFrame&) override { return true; }
  bool onMediaPlayerVideoFrame(VideoFrame&, int) override { return true; }
  bool onTranscodedVideoFrame(VideoFrame&) override { return true; }
  bool onRenderVideoFrame(const char* channelId, rtc::uid_t remoteUid, VideoFrame& f) override;
  media::base::VIDEO_PIXEL_FORMAT getVideoFormatPreference() override { return media::base::VIDEO_PIXEL_I420; }
  uint32_t getObservedFramePosition() override { return media::base::POSITION_PRE_RENDERER; }
};

class Events : public IRtcEngineEventHandler {
 public:
  Ctx* ctx = nullptr;
  void say(const char* fmt, ...);
  void onJoinChannelSuccess(const char* channel, uid_t uid, int elapsed) override {
    say("joined channel as %u (%d ms)", uid, elapsed);
  }
  void onError(int err, const char* msg) override { say("error %d %s", err, msg ? msg : ""); }
  void onUserJoined(uid_t uid, int) override { say("user joined %u", uid); }
  void onUserOffline(uid_t uid, USER_OFFLINE_REASON_TYPE reason) override {
    say("user left %u reason %d", uid, (int)reason);
  }
  void onRemoteVideoStateChanged(uid_t uid, REMOTE_VIDEO_STATE state, REMOTE_VIDEO_STATE_REASON reason,
                                 int) override {
    say("remote video %u state %d reason %d", uid, (int)state, (int)reason);
  }
  void onTokenPrivilegeWillExpire(const char*) override { say("token-will-expire"); }
  void onRequestToken() override { say("token-expired"); }
  void onConnectionStateChanged(CONNECTION_STATE_TYPE state, CONNECTION_CHANGED_REASON_TYPE reason) override {
    say("connection state %d reason %d", (int)state, (int)reason);
  }
};

struct Ctx {
  IRtcEngine* engine = nullptr;
  IMediaEngine* media = nullptr;
  FrameObs obs;
  Events events;
  ebo_frame_cb on_frame = nullptr;
  ebo_event_cb on_event = nullptr;
  void* ud = nullptr;
};

bool FrameObs::onRenderVideoFrame(const char*, rtc::uid_t uid, VideoFrame& f) {
  if (ctx && ctx->on_frame && f.yBuffer && f.uBuffer && f.vBuffer) {
    ctx->on_frame(ctx->ud, uid, f.width, f.height, f.yBuffer, f.yStride, f.uBuffer, f.uStride,
                  f.vBuffer, f.vStride);
  }
  return true;
}

void Events::say(const char* fmt, ...) {
  if (!ctx || !ctx->on_event) return;
  char buf[512];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  ctx->on_event(ctx->ud, buf);
}

}  // namespace

extern "C" {

// Returns a handle, or nullptr on failure (*err gets the SDK error code).
void* ebo_rtc_start(const char* app_id, const char* token, const char* channel, unsigned int uid,
                    const char* log_path, ebo_frame_cb on_frame, ebo_event_cb on_event, void* ud,
                    int* err) {
  Ctx* c = new Ctx();
  c->on_frame = on_frame;
  c->on_event = on_event;
  c->ud = ud;
  c->obs.ctx = c;
  c->events.ctx = c;

  c->engine = createAgoraRtcEngine();
  if (!c->engine) {
    if (err) *err = -1;
    delete c;
    return nullptr;
  }
  RtcEngineContext ctx;
  ctx.eventHandler = &c->events;
  ctx.appId = app_id;
  ctx.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
  ctx.audioScenario = AUDIO_SCENARIO_GAME_STREAMING;
  if (log_path && *log_path) ctx.logConfig.filePath = log_path;
  int r = c->engine->initialize(ctx);
  if (r != 0) {
    if (err) *err = r;
    c->engine->release(true);
    delete c;
    return nullptr;
  }

  // The robot's mic uses a telephony codec (payload type 8). Same params as the HA add-on.
  c->engine->setParameters("{\"che.audio.codec_unfallback\":[0,8,9]}");
  c->engine->setParameters("{\"che.audio.custom_payload_type\":8}");

  c->engine->queryInterface(AGORA_IID_MEDIA_ENGINE, (void**)&c->media);
  if (c->media) c->media->registerVideoFrameObserver(&c->obs);

  c->engine->enableVideo();
  c->engine->enableLocalVideo(false);   // never open our webcam
  c->engine->enableLocalAudio(false);   // never open our microphone
  c->engine->muteAllRemoteAudioStreams(true);  // "Listen" turns this on

  ChannelMediaOptions o;
  o.clientRoleType = CLIENT_ROLE_BROADCASTER;
  o.channelProfile = CHANNEL_PROFILE_LIVE_BROADCASTING;
  o.publishCameraTrack = false;
  o.publishMicrophoneTrack = false;
  o.autoSubscribeVideo = true;
  o.autoSubscribeAudio = true;
  r = c->engine->joinChannel(token, channel, uid, o);
  if (r != 0) {
    if (err) *err = r;
    if (c->media) c->media->registerVideoFrameObserver(nullptr);
    c->engine->release(true);
    delete c;
    return nullptr;
  }
  if (err) *err = 0;
  return c;
}

void ebo_rtc_listen(void* h, int on) {
  Ctx* c = static_cast<Ctx*>(h);
  if (c && c->engine) c->engine->muteAllRemoteAudioStreams(on == 0);
}

// Push-to-talk: publish our microphone to the robot while `on`.
int ebo_rtc_talk(void* h, int on) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c || !c->engine) return -1;
  c->engine->enableLocalAudio(on != 0);
  ChannelMediaOptions o;
  o.publishMicrophoneTrack = on != 0;
  return c->engine->updateChannelMediaOptions(o);
}

void ebo_rtc_stop(void* h) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c) return;
  if (c->media) c->media->registerVideoFrameObserver(nullptr);
  c->on_frame = nullptr;
  c->on_event = nullptr;
  c->engine->leaveChannel();
  c->engine->release(true);  // synchronous: no callbacks after this
  delete c;
}

}  // extern "C"
