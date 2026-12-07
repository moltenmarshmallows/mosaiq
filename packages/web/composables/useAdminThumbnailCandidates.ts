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
  loadSeq: number;
};

const closedPickerState = (): PickerState => ({
  open: false,
  videoId: null,
  title: '',
  loading: false,
  error: '',
  candidates: [],
  selectingKey: null,
  loadSeq: 0,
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

  const load = async (videoId: string, session: PickerState) => {
    if (state.value !== session || !session.open || session.videoId !== videoId) return;
    const loadSeq = ++session.loadSeq;
    session.loading = true;
    session.error = '';
    const isCurrentLoad = () => state.value === session && session.loadSeq === loadSeq;
    try {
      const data = await apiFetch(
        `/api/admin/videos/${encodeURIComponent(videoId)}/thumbnail-candidates`,
      );
      if (!isCurrentLoad()) return;
      session.candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    } catch (err) {
      if (!isCurrentLoad()) return;
      session.error = err instanceof Error ? err.message : 'Failed to load frame choices';
    } finally {
      if (isCurrentLoad()) session.loading = false;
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
      loadSeq: 0,
    };
    return load(video.id, state.value);
  };

  const close = () => {
    state.value = closedPickerState();
  };

  const refresh = () => {
    const current = state.value;
    if (current.open && current.videoId) return load(current.videoId, current);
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
      if (state.value === current) close();
      return data?.thumbnails ?? null;
    } catch (err) {
      if (state.value === current && current.open) {
        current.error = err instanceof Error ? err.message : 'Failed to use this frame';
        current.selectingKey = null;
      }
      return null;
    }
  };

  return { state, open, close, refresh, select };
}
