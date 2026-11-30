검증용 영상은 단색 화면과 440Hz 사인파를 FFmpeg로 생성했다. 외부 영상 콘텐츠가 포함되지 않는다. MP4와 두 화질의 HLS를 실제 Chromium 재생·탐색 검증에 사용한다. 앱 빌드나 API 함수에는 포함하지 않는다.

`resume-cut.mp4` is a synthetic 210-second, four-frame-per-second red clip that cuts to blue at 30.5 seconds. The exact-second resume artwork regression uses this cut. Reproduce it with `ffmpeg -f lavfi -i "color=red:size=240x136:rate=4,drawbox=color=blue:t=fill:enable='gte(t,30.5)'" -t 210 -c:v libx264 -threads 1 -preset ultrafast -movflags +faststart resume-cut.mp4`.

The device EDL test uses a synthetic 64×48 red video that turns blue after one second (H.264, 8 fps, keyframe interval 4, 3 seconds) and a synthetic 440 Hz tone (AAC, 48 kHz, 3 seconds). Both use fragmented MP4 with an empty moov and default-base-is-moof. No source media is used.

The WatchPage subtitle timing fixture is a 700-second synthetic black H.264 clip at 160×90 and 2 fps. It supplies the real decoded clock for VTT and paused ASS rendering regressions.
