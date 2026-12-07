# Video frame thumbnails (`video-frame-thumbnails`)

**Issue:** [#1088](https://github.com/moltenmarshmallows/mosaiq/issues/1088)

## Goal

After an admin uploads a video, let an editor choose the thumbnail from a small set of frames extracted from that video. Manual image upload remains available.

## MVP scope

- The media pipeline probes duration as it already does, then extracts up to six representative JPEG frames with `ffmpeg`.
- Candidates and a small manifest are stored under `thumbnails/{videoId}/candidates/` in the existing object bucket.
- `@vmp/api` exposes admin-only endpoints to list candidates and apply one through the existing thumbnail variant writer (`original` + `large`/`medium`/`small`, cache-busted `videos.thumbnail_url`).
- The admin video table gets a frame-picker modal with loading, not-ready, error, and selection states.
- Extraction failure is non-fatal: video encoding and raw playback must not fail because thumbnails could not be generated.

## Non-goals

- Exact scrubbing / arbitrary timestamp selection
- Automatic thumbnail selection
- Backfill for existing videos
- Livestream thumbnails
- New dependencies or D1 schema changes

## Notes

- Candidates can appear only after ingest/probing, not immediately when browser multipart upload completes; the admin modal exposes a refresh path.
- Candidate frames live under the existing public thumbnail asset prefix, like active thumbnails. Video deletion already removes the full `thumbnails/{videoId}/` prefix.
