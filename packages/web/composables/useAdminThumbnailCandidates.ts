import { ref } from 'vue';

export type AdminThumbnailCandidate = {
  index: number;
  key: string;
  timeSec: number | null;
  url: string;
};

type PickerState = {
  open: boolean;
  videoId: string | null;
  title: string;
  loading: boolean;
  error: string;
  candidates: AdminThumbnailCandidate[];
  selectingKey: string | null;
};

const closedPickerState = (): PickerState => ({
  open: false,
  videoId: null,
  title: '',
  loading: false,
  error: '',
  candidates: [],
  selectingKey: null,
});

export function useAdminThumbnailCandidates(
  apiUrl: string,
  authHeader: () => Record<string, string>,
) {
  const state = ref<PickerState>(closedPickerState());

  const apiFetch = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${apiUrl}${path}`, {
      ...init,
      headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...authHeader() },
    });
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      candidates?: AdminThumbnailCandidate[];
      thumbnails?: { large?: string };
    } | null;
    if (!res.ok) throw new Error(body?.error || `Thumbnail frames API error ${res.status}`);
    return body;
  };

  const load = async (videoId: string) => {
    const current = state.value;
    if (!current.open || current.videoId !== videoId) return;
    current.loading = true;
    current.error = '';
    try {
      const data = await apiFetch(
        `/api/admin/videos/${encodeURIComponent(videoId)}/thumbnail-candidates`,
      );
      const latest = state.value;
      if (!latest.open || latest.videoId !== videoId) return;
      latest.candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    } catch (err) {
      const latest = state.value;
      if (!latest.open || latest.videoId !== videoId) return;
      latest.error = err instanceof Error ? err.message : 'Failed to load frame choices';
    } finally {
      const latest = state.value;
      if (latest.open && latest.videoId === videoId) latest.loading = false;
    }
  };

  const open = (video: { id: string; title: string }) => {
    state.value = {
      ...closedPickerState(),
      open: true,
      videoId: video.id,
      title: video.title,
      loading: true,
      error: '',
      candidates: [],
      selectingKey: null,
    };
    return load(video.id);
  };

  const close = () => {
    state.value = closedPickerState();
  };

  const refresh = () => {
    const current = state.value;
    if (current.open && current.videoId) void load(current.videoId);
  };

  const select = async (candidate: AdminThumbnailCandidate) => {
    const current = state.value;
    if (!current.open || !current.videoId || current.selectingKey) return null;
    current.selectingKey = candidate.key;
    current.error = '';
    try {
      const data = await apiFetch(
        `/api/admin/videos/${encodeURIComponent(current.videoId)}/thumbnail-candidates/select`,
        { method: 'POST', body: JSON.stringify({ key: candidate.key }) },
      );
      close();
      return data?.thumbnails ?? null;
    } catch (err) {
      const latest = state.value;
      if (latest.open) {
        latest.error = err instanceof Error ? err.message : 'Failed to use this frame';
        latest.selectingKey = null;
      }
      return null;
    }
  };

  return { state, open, close, refresh, select };
}
