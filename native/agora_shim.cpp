// Small C bridge over the Agora Native SDK (C++), so Rust can join the robot's
// RTC channel and receive decoded video frames (I420). The robot streams H.265;
// the native SDK decodes it (the WebView could not).
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <cstdint>

#include "IAgoraRtcEngine.h"
#include "IAgoraMediaEngine.h"
#include "IAgoraMediaRecorder.h"
#include <map>
#include <string>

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
  void onAudioMixingStateChanged(AUDIO_MIXING_STATE_TYPE state, AUDIO_MIXING_REASON_TYPE reason) override {
    say("mixing state %d reason %d", (int)state, (int)reason);
  }
  void onNetworkQuality(uid_t uid, int tx, int rx) override;
  void onConnectionStateChanged(CONNECTION_STATE_TYPE state, CONNECTION_CHANGED_REASON_TYPE reason) override {
    say("connection state %d reason %d", (int)state, (int)reason);
  }
};

class RecObs : public IMediaRecorderObserver {
 public:
  Ctx* ctx = nullptr;
  void onRecorderStateChanged(const char*, rtc::uid_t uid, RecorderState state, RecorderReasonCode reason) override;
  void onRecorderInfoUpdated(const char*, rtc::uid_t, const RecorderInfo&) override {}
};

struct Ctx {
  IRtcEngine* engine = nullptr;
  IMediaEngine* media = nullptr;
  FrameObs obs;
  Events events;
  ebo_frame_cb on_frame = nullptr;
  ebo_event_cb on_event = nullptr;
  void* ud = nullptr;
  std::string channel;
  RecObs rec_obs;
  agora_refptr<IMediaRecorder> recorder;
  std::map<uid_t, int> last_q;  // last reported quality per uid
  bool listening = false;
  bool talking = false;  // push-to-talk: real mic is live
  bool playing = false;  // a sound file is mixed into our audio track
};

// Publish our audio track while talking or playing. The mic signal is muted unless talking.
static int apply_audio(Ctx* c) {
  bool on = c->talking || c->playing;
  c->engine->muteRecordingSignal(!c->talking);
  c->engine->enableLocalAudio(on);
  ChannelMediaOptions o;
  o.publishMicrophoneTrack = on;
  return c->engine->updateChannelMediaOptions(o);
}

bool FrameObs::onRenderVideoFrame(const char*, rtc::uid_t uid, VideoFrame& f) {
  if (ctx && ctx->on_frame && f.yBuffer && f.uBuffer && f.vBuffer) {
    ctx->on_frame(ctx->ud, uid, f.width, f.height, f.yBuffer, f.yStride, f.uBuffer, f.uStride,
                  f.vBuffer, f.vStride);
  }
  return true;
}

void Events::onNetworkQuality(uid_t uid, int tx, int rx) {
  // uid 0 = us (rx = our download). Other uid = the robot (tx = its upload).
  // 0 unknown, 1 excellent, 2 good, 3 poor, 4 bad, 5 very bad, 6 down
  int q = uid == 0 ? rx : tx;
  if (!ctx) return;
  auto it = ctx->last_q.find(uid);
  if (it != ctx->last_q.end() && it->second == q) return;
  ctx->last_q[uid] = q;
  say("quality %u %d", uid, q);
}

void RecObs::onRecorderStateChanged(const char*, rtc::uid_t, RecorderState state, RecorderReasonCode reason) {
  if (ctx) ctx->events.say("recorder state %d reason %d", (int)state, (int)reason);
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
  c->rec_obs.ctx = c;
  c->channel = channel ? channel : "";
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

// Receive the robot's audio while listening or recording; only play it out loud when listening.
static void apply_rx(Ctx* c) {
  bool rx = c->listening || c->recorder;
  c->engine->muteAllRemoteAudioStreams(!rx);
  c->engine->adjustPlaybackSignalVolume(c->listening ? 100 : 0);
}

void ebo_rtc_listen(void* h, int on) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c || !c->engine) return;
  c->listening = on != 0;
  apply_rx(c);
}

// Record the robot's video (+ audio) to an MP4 file. robot_uid = the robot's RTC uid.
int ebo_rtc_record_start(void* h, unsigned int robot_uid, const char* path) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c || !c->engine || !path) return -1;
  if (c->recorder) return -2;  // already recording
  RecorderStreamInfo info(c->channel.c_str(), robot_uid);
  c->recorder = c->engine->createMediaRecorder(info);
  if (!c->recorder) return -3;
  c->recorder->setMediaRecorderObserver(&c->rec_obs);
  apply_rx(c);
  MediaRecorderConfiguration cfg;
  cfg.storagePath = path;
  cfg.containerFormat = FORMAT_MP4;
  cfg.streamType = STREAM_TYPE_BOTH;
  cfg.maxDurationMs = 2 * 60 * 60 * 1000;  // 2 h
  cfg.recorderInfoUpdateInterval = 0;
  int r = c->recorder->startRecording(cfg);
  if (r != 0) {
    c->engine->destroyMediaRecorder(c->recorder);
    c->recorder = nullptr;
    apply_rx(c);
  }
  return r;
}

int ebo_rtc_record_stop(void* h) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c || !c->engine || !c->recorder) return -1;
  int r = c->recorder->stopRecording();
  c->recorder->setMediaRecorderObserver(nullptr);
  c->engine->destroyMediaRecorder(c->recorder);
  c->recorder = nullptr;
  apply_rx(c);
  return r;
}

// Push-to-talk: publish our microphone to the robot while `on`.
int ebo_rtc_talk(void* h, int on) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c || !c->engine) return -1;
  c->talking = on != 0;
  return apply_audio(c);
}

// Play a sound file (mp3, wav, m4a, ...) on the robot's speaker. volume 0..100.
int ebo_rtc_play(void* h, const char* path, int volume) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c || !c->engine || !path) return -1;
  c->engine->stopAudioMixing();
  c->playing = true;
  int r = apply_audio(c);
  if (r != 0) return r;
  c->engine->adjustAudioMixingVolume(volume);
  r = c->engine->startAudioMixing(path, false, 1);
  if (r != 0) { c->playing = false; apply_audio(c); }
  return r;
}

// Stop the sound file (also call this after "mixing state 713/714" to free the track).
int ebo_rtc_play_stop(void* h) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c || !c->engine) return -1;
  c->engine->stopAudioMixing();
  c->playing = false;
  return apply_audio(c);
}

void ebo_rtc_stop(void* h) {
  Ctx* c = static_cast<Ctx*>(h);
  if (!c) return;
  if (c->media) c->media->registerVideoFrameObserver(nullptr);
  if (c->recorder) {  // finish the MP4 file before we leave
    c->recorder->stopRecording();
    c->recorder->setMediaRecorderObserver(nullptr);
    c->engine->destroyMediaRecorder(c->recorder);
    c->recorder = nullptr;
  }
  c->on_frame = nullptr;
  c->on_event = nullptr;
  c->engine->leaveChannel();
  c->engine->release(true);  // synchronous: no callbacks after this
  delete c;
}

}  // extern "C"
