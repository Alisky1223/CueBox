# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.9.4] - 2026-12-13

### Fixed

- **Watch together connection health** starts as _Verifying partner connection_ and only reports Connected after the partner's own updates arrive, so an open relay socket is no longer mistaken for a working session. The menu also shows the measured one-way latency.
- **Watch together recovery** reopens the room automatically when the partner stops answering for 30 seconds, instead of leaving a session that can never sync. Both viewers rebuild the session after a rejoin, and a clean rejoin no longer tells the partner the seat went empty.
- **Watch together playback drift** between 0.12 and 0.5 seconds is corrected by easing the playback rate by three percent for up to four seconds instead of seeking, so small timing differences after a reconnect no longer stutter the video. Larger drift still seeks.
- **Watch together heartbeats** keep flowing on mildly congested sockets; only a congested socket (4 KB buffered) drops a heartbeat.

## [0.9.3] - 2026-12-08

### Added

- **Watch together connection log** records relay and partner latency, chat delivery time, socket close details, network and browser visibility changes, and outgoing congestion. Copy or download the log while connected to compare what each viewer experienced.

## [0.9.2] - 2026-12-08

### Fixed

- **Watch together partner health** is shown separately from the relay connection. The menu shows when the partner is slow or unresponsive, then returns to Connected when traffic resumes.
- **Watch together shared links** load paused on both devices. The viewer who shared the link waits for their partner to start it. Buffering pauses both players until they're ready again. A playback failure or partner disconnect stops playback so the link can be reopened. Both viewers need CueBox 0.9.2 or newer for coordinated link playback.

## [0.9.1] - 2026-12-08

### Fixed

- **Watch together connections** tolerate delayed replies and probe again after device sleep. If the connection drops, CueBox keeps trying to rejoin with the same room code.
- **Watch together text chat** queues messages during interruptions, retries them when the same partner reconnects, and displays delivery status. Retries appear only once for the recipient. The queue lives in memory for the current session.
- **Watch together playback** restores the latest play, pause, and seek state after reconnecting.

## [0.9.0] - 2026-11-27

### Added

- **Watch together on the start screen**: create or join a room, chat, and use your microphone before opening a video. The room, chat history, and microphone state carry over into the player.
- **Shared video links**: when either viewer plays a video from a link, CueBox opens it on both devices. Playback sync starts once both players are ready.

## [0.8.0] - 2026-11-27

### Added

- **Cloudflare voice relay**: when WebRTC is unavailable, both viewers can opt in under **Watch together → Network settings** before joining to send mic audio through the Watch together relay.
- **Watch together saved relays**: save several TURN relay servers (e.g. one from metered.ca) under Network settings and pick which to use, or switch back to the free relay. They stay in your browser only; an existing relay setting is kept as "My relay".
- **Watch together connection log**: under Network settings, copy or download a log of recent connection attempts (pairing server, connection steps, relay use) to find out why connecting fails. Kept across reloads; no addresses or passwords are stored.

### Changed

- **Watch together connection**: room pairing, playback sync, chat, and reactions now use a Cloudflare WebSocket relay. Voice audio uses WebRTC by default.

## [0.7.1] - 2026-11-04

### Added

- **Watch together network settings**: add your own TURN relay server (URL, username, password) to connect when a network blocks direct connections.

### Changed

- **Watch together connects on weaker networks**: relays over TCP for networks that block UDP, more time to connect on slow links, and voice uses less bandwidth. If the connection drops, the guest reconnects automatically and gets their spot back; a dead connection is noticed within about 15 seconds.

## [0.7.0] - 2026-10-30

### Added

- **Phone gestures**: over the video, drag up or down on the right side for volume (not on iPhone/iPad, where only the hardware buttons change it) or on the left side for video brightness, and drag sideways to seek. Brightness changes the picture only, not the phone's screen setting, and is remembered.
- **Watch together voice chat**: the mic button lets you talk to your partner. **Open mic** sends only sound over an adjustable threshold, so background noise stays out; **Push to talk** sends while you hold the mic button or `V`. Switch modes at the top right. The movie gets quieter while your partner talks, and their volume is adjustable, both in the Watch together menu. Voice goes directly between the two browsers.

### Changed

- On phones, tapping the video shows the controls instead of pausing. Use the play button to pause.

## [0.6.0] - 2026-10-28

### Added

- **Watch together chat**: once connected, the chat button opens a panel over the video (works in fullscreen) to message your partner and send quick emoji reactions. Messages that arrive while the panel is closed pop up briefly over the video. Set a name in the panel to show it to your partner. Chat goes directly between the two browsers and isn't saved.

## [0.5.0] - 2026-10-28

### Added

- **Play from a link**: paste a direct link to a video file on the start screen, or use **Open link** (`U`) in the top bar, and it streams right away. Embedded audio tracks and the HEVC check also work when the server allows CueBox to read the file (CORS with range requests); embedded subtitles aren't scanned for links.
- **Subtitle and audio from a link**: **Add subtitle from link…** in the subtitle menu and **Add audio from link…** in the audio menu (e.g. a separately hosted dub, played in sync with the video). Subtitle links need a server that allows CORS.

## [0.4.0] - 2026-10-16

### Added

- **Watch together**: pair with someone on another device using a short code. Play, pause, seeking and speed stay in sync while each of you plays your own copy of the video. Needs internet; only playback commands are sent.

## [0.3.0] - 2026-10-09

### Added

- Installable app (PWA) at [alisky1223.github.io/CueBox](https://alisky1223.github.io/CueBox/). It works offline and opens `.mkv`, `.mp4` and `.webm` files from the OS.

## [0.2.0] - 2026-10-09

### Added

- New interface with a dark cinematic theme, a drop-zone start screen and toast notifications.
- Custom player controls: seek bar with time preview, ±10s buttons, volume, speed, picture-in-picture and fullscreen. Controls hide on their own during playback.
- Subtitle menu with track picker, size, background style and timing delay.
- Audio track menu (`A` to cycle) for videos with multiple dubs. It uses the browser's `audioTracks` where available. Otherwise it extracts the track from the MKV/WebM and plays it in sync with the video.
- Keyboard shortcuts.
- Volume and subtitle style are remembered between sessions.
- HEVC/x265 videos the browser can't decode now show steps to enable HEVC playback instead of a black picture or a generic error.

### Fixed

- Opening the source `index.html` directly made the page, including Open video, do nothing. It now shows a message explaining how to run CueBox.

## [0.1.0] - 2026-10-08

### Added

- Open local videos with the file picker or drag and drop.
- Embedded text subtitles (SRT/ASS/SSA/WebVTT) in MKV/WebM are extracted in the browser and turned on automatically.
- Load external `.srt`, `.vtt`, `.ass` and `.ssa` subtitles, with Windows-1256 and UTF-16 detection.
- Subtitle track picker with an **Off** option.
- Single-file offline build, plus unit tests, linting and CI.

### Fixed

- Embedded ASS subtitles showed raw event text instead of the dialogue.
