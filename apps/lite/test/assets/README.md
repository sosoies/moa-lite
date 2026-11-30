검증용 영상은 단색 화면과 440Hz 사인파를 FFmpeg로 생성했다. 외부 영상 콘텐츠가 포함되지 않는다. MP4와 두 화질의 HLS를 실제 Chromium 재생·탐색 검증에 사용한다. 앱 빌드나 API 함수에는 포함하지 않는다.

`resume-cut.mp4` is a synthetic 210-second, four-frame-per-second red clip that cuts to blue at 30.5 seconds. The exact-second resume artwork regression uses this cut. Reproduce it with `ffmpeg -f lavfi -i "color=red:size=240x136:rate=4,drawbox=color=blue:t=fill:enable='gte(t,30.5)'" -t 210 -c:v libx264 -threads 1 -preset ultrafast -movflags +faststart resume-cut.mp4`.
