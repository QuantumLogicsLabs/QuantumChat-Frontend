import {
  BookmarkPlus,
  ChevronLeft,
  Eye,
  Flag,
  Mic,
  MoreVertical,
  Paperclip,
  Repeat2,
  RotateCw,
  Send,
  Share2,
  Smile,
  Square,
  Sticker,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { forwardRef, lazy, Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import client, { reactToStory, submitReport } from '../api/client.js';
import { getSocket } from '../api/socket.js';
import { pickRandom, sealBytes, sealMessage } from '../crypto/keys.js';
import { getCurrentKeySet } from '../crypto/keyStorage.js';
import { COMPOSER_EMOJIS, searchEmojis } from '../utils/emojis.js';
import { formatStatusTimestamp } from '../utils/formatStatusTime.js';
import { getDisplayName } from '../utils/getDisplayName.js';
import { removeOfflineMessage, saveOfflineMessage } from '../utils/offlineMessageQueue.js';
import {
  cacheKeyForStory,
  resolveStoryMediaBlob,
  storyMediaBlobCache,
  storyMediaCache,
  unlockStoryKey,
  viewerCanSeeStory,
  withSealedCaption,
} from '../utils/storyMedia.js';
import ConfirmDialog from './ConfirmDialog.jsx';
import LazyChunkErrorBoundary, { ModalLoadingFallback } from './LazyChunkErrorBoundary.jsx';
import StickerPicker from './StickerPicker.jsx';
import StoryCaptionOverlay from './StoryCaptionOverlay.jsx';
import { useToast } from './ToastProvider.jsx';
import UserAvatar from './UserAvatar.jsx';

const HighlightPickerSheet = lazy(() => import('./HighlightPickerSheet.jsx'));

const IMAGE_DURATION_MS = 5000;
const TEXT_DURATION_MS = 5000;
const MAX_VIDEO_DURATION_MS = 30_000;
const QUICK_REACTIONS = ['😍', '😂', '😮', '😥', '🙏', '👏', '🎉', '💯'];

const REPORT_REASONS = [
  { value: 'spam', label: 'Spam' },
  { value: 'harassment', label: 'Harassment or bullying' },
  { value: 'inappropriate_content', label: 'Inappropriate content' },
  { value: 'impersonation', label: 'Impersonation' },
  { value: 'scam_or_fraud', label: 'Scam or fraud' },
  { value: 'other', label: 'Something else' },
];

function formatRemaining(expiresAtStr) {
  if (!expiresAtStr) return '';
  const diffMs = new Date(expiresAtStr).getTime() - Date.now();
  if (diffMs <= 0) return 'Expired';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h left`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h left` : `${days}d left`;
}

/** Full-screen "Viewed by N" sheet, opened from the eye icon or swipe-up on own status. */
function StoryViewersSheet({ viewerCount, viewers, viewersHidden, viewersHiddenReason, onClose }) {
  return (
    <div className="story-viewers-sheet-overlay" onClick={onClose} role="presentation">
      <div
        className="story-viewers-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={`Viewed by ${viewerCount}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="story-viewers-sheet-header">
          <span>Viewed by {viewerCount}</span>
          <button type="button" onClick={onClose} aria-label="Close viewers list">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="story-viewers-sheet-list">
          {viewersHidden ? (
            <p className="empty-hint">
              {viewersHiddenReason || 'Viewer identities are hidden while "View stories anonymously" is on'}
            </p>
          ) : viewers.length === 0 ? (
            <p className="empty-hint">No views yet</p>
          ) : (
            viewers.map((v) => (
              <div key={v.id} className="story-viewers-sheet-row">
                <UserAvatar userId={v.id} name={v.username} hasAvatar={v.hasAvatar} size="sm" />
                <span className="story-viewers-sheet-name">{v.username}</span>
                {v.reaction && (
                  <span
                    className="story-viewers-sheet-reaction"
                    aria-label={`Reacted ${v.reaction}`}
                    title={`Reacted ${v.reaction}`}
                  >
                    {v.reaction}
                  </span>
                )}
                <span className="story-viewers-sheet-time">
                  {formatStatusTimestamp(v.viewedAt)}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

const StoryViewer = forwardRef(function StoryViewer(
  {
    queue,
    group,
    startGroupIndex = 0,
    startIndex = 0,
    currentUserId,
    users = [],
    mutedUserIds,
    onToggleMute,
    onMarkViewed,
    getFirstUnviewedIndex,
    onClose,
    onDeleted,
    onError,
    onReshareStory,
    pendingReplies,
    onUpsertReplyOutbox,
    onRemoveReplyOutbox,
    onReplySent,
    onShareStory,
  },
  ref
) {
  const { showToast } = useToast();

  // Snapshotted queue so moving a contact from Recent -> Viewed while watching
  // never unexpectedly shifts the active viewerQueue mid-playback.
  const [viewerQueue, setViewerQueue] = useState(() =>
    Array.isArray(queue) && queue.length ? queue : group ? [group] : []
  );
  const [groupIndex, setGroupIndex] = useState(startGroupIndex);
  const [index, setIndex] = useState(startIndex || 0);

  const activeGroup = viewerQueue[groupIndex] || group;
  const rawStory = activeGroup?.items?.[index];
  // Sealed stories carry their caption inside the viewer's encrypted envelope.
  const story = useMemo(() => withSealedCaption(rawStory, currentUserId), [rawStory, currentUserId]);
  const isOwn = String(activeGroup?.user?.id) === String(currentUserId);
  const isMutedOwner = Boolean(!isOwn && mutedUserIds?.has(String(activeGroup?.user?.id)));

  const [resharing, setResharing] = useState(false);
  const [viewerCount, setViewerCount] = useState(0);
  const [viewers, setViewers] = useState([]);
  const [viewersHidden, setViewersHidden] = useState(false);
  const [viewersHiddenReason, setViewersHiddenReason] = useState('');
  const [viewersOpen, setViewersOpen] = useState(false);

  const [mediaUrl, setMediaUrl] = useState(null);
  const [mediaBlob, setMediaBlob] = useState(null);
  const [blockedReason, setBlockedReason] = useState('');
  const [loadPhase, setLoadPhase] = useState('');
  const [downloadPct, setDownloadPct] = useState(null);
  const [slowLoad, setSlowLoad] = useState(false);

  const [progress, setProgress] = useState(0); // 0..1 for current segment
  const [videoDurationMs, setVideoDurationMs] = useState(null);
  const [isHolding, setIsHolding] = useState(false);
  const [replyFocused, setReplyFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportReason, setReportReason] = useState('spam');
  const [reportDetails, setReportDetails] = useState('');
  const [reportBusy, setReportBusy] = useState(false);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [replySentFlash, setReplySentFlash] = useState('');
  const [localReplyOutbox, setLocalReplyOutbox] = useState([]);
  const replySentTimerRef = useRef(null);
  const replyInputRef = useRef(null);
  const [reacting, setReacting] = useState(false);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [emojiQuery, setEmojiQuery] = useState('');
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const [reactionQuery, setReactionQuery] = useState('');
  const [burst, setBurst] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const replyFileInputRef = useRef(null);
  const [replyRecording, setReplyRecording] = useState(false);
  const [replyRecordSeconds, setReplyRecordSeconds] = useState(0);
  const replyMediaRecorderRef = useRef(null);
  const replyMediaStreamRef = useRef(null);
  const replyRecordChunksRef = useRef([]);
  const replyRecordTimerRef = useRef(null);
  const replyRecordStartedAtRef = useRef(0);
  const [gifPickerOpen, setGifPickerOpen] = useState(false);
  const [gifQuery, setGifQuery] = useState('');
  const [gifResults, setGifResults] = useState([]);
  const [gifLoading, setGifLoading] = useState(false);
  const [stickerPickerOpen, setStickerPickerOpen] = useState(false);
  const [reactionBarOpen, setReactionBarOpen] = useState(false);
  const [myReactionsMap, setMyReactionsMap] = useState({});
  const [saveHighlightOpen, setSaveHighlightOpen] = useState(false);

  const videoElRef = useRef(null);
  const audioElRef = useRef(null);
  const markedViewedSetRef = useRef(new Set());
  const elapsedMsRef = useRef(0);

  const ownerDisplayName = useMemo(() => {
    const u = activeGroup?.user;
    if (!u) return 'User';
    return getDisplayName(u) || u.displayName || u.username || 'User';
  }, [activeGroup?.user]);

  const prefersReducedMotion = useMemo(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    []
  );

  const isPaused =
    isHolding ||
    replyFocused ||
    menuOpen ||
    reportOpen ||
    viewersOpen ||
    confirmDelete ||
    emojiPickerOpen ||
    reactionPickerOpen ||
    gifPickerOpen ||
    stickerPickerOpen ||
    reactionBarOpen ||
    saveHighlightOpen ||
    replyRecording ||
    Boolean(blockedReason) ||
    !mediaUrl;

  const activeReaction = story?.id ? (myReactionsMap[story.id] ?? story.myReaction ?? null) : null;

  const durationMs = useMemo(() => {
    if (!story) return IMAGE_DURATION_MS;
    if (story.mediaType === 'video') {
      const raw = videoDurationMs || story.durationMs || MAX_VIDEO_DURATION_MS;
      return Math.min(Math.max(raw, 1000), MAX_VIDEO_DURATION_MS);
    }
    if (story.mediaType === 'audio') {
      const raw = videoDurationMs || story.durationMs || 15_000;
      return Math.min(Math.max(raw, 1000), MAX_VIDEO_DURATION_MS);
    }
    if (story.mediaType === 'text') return TEXT_DURATION_MS;
    return IMAGE_DURATION_MS;
  }, [story, videoDurationMs]);

  const goNext = useCallback(() => {
    if (!activeGroup) {
      onClose?.();
      return;
    }
    if (index < activeGroup.items.length - 1) {
      setIndex((i) => i + 1);
      return;
    }
    // Auto-open the next contact's status at their first unviewed item.
    if (groupIndex < viewerQueue.length - 1) {
      const nextGroupIdx = groupIndex + 1;
      const nextGroup = viewerQueue[nextGroupIdx];
      const nextItemIdx = getFirstUnviewedIndex ? getFirstUnviewedIndex(nextGroup) : 0;
      setGroupIndex(nextGroupIdx);
      setIndex(nextItemIdx);
      return;
    }
    onClose?.();
  }, [activeGroup, index, groupIndex, viewerQueue, getFirstUnviewedIndex, onClose]);

  const goPrev = useCallback(() => {
    if (index > 0) {
      setIndex((i) => i - 1);
      return;
    }
    if (groupIndex > 0) {
      const prevGroupIdx = groupIndex - 1;
      const prevGroup = viewerQueue[prevGroupIdx];
      setGroupIndex(prevGroupIdx);
      setIndex(Math.max(0, (prevGroup?.items?.length || 1) - 1));
    }
  }, [index, groupIndex, viewerQueue]);

  useEffect(() => {
    return () => {
      if (replySentTimerRef.current) clearTimeout(replySentTimerRef.current);
    };
  }, []);

  // Load current story media (or decrypt sealed blob)
  useEffect(() => {
    if (!story) return undefined;
    const abortController = new AbortController();
    let objectUrl;
    let usedCache = false;
    let settled = false;

    setMediaUrl(null);
    setMediaBlob(null);
    setBlockedReason('');
    setLoadPhase('');
    setDownloadPct(null);
    setSlowLoad(false);
    setSaveHighlightOpen(false);
    setVideoDurationMs(null);
    setProgress(0);
    elapsedMsRef.current = 0;

    const slowTimer = setTimeout(() => setSlowLoad(true), 5000);
    const failSafeTimer = setTimeout(() => {
      if (settled || abortController.signal.aborted) return;
      settled = true;
      setLoadPhase('');
      setBlockedReason('Status media is taking too long — close and open again');
    }, 50_000);

    function markStartedPlaying() {
      const sid = String(story.id);
      if (markedViewedSetRef.current.has(sid)) return;
      markedViewedSetRef.current.add(sid);
      onMarkViewed?.(story.id, { isOwn });
    }

    (async () => {
      const cacheKey = cacheKeyForStory(story);
      const cachedUrl = storyMediaCache.get(cacheKey);
      const cachedBlob = storyMediaBlobCache.get(cacheKey);
      if (cachedUrl && cachedBlob) {
        usedCache = true;
        settled = true;
        setMediaUrl(cachedUrl);
        setMediaBlob(cachedBlob);
        markStartedPlaying();
        return;
      }

      let unlocked;
      if (story.sealed) {
        unlocked = unlockStoryKey(story, currentUserId);
        const ivB64 = unlocked?.payload?.ivB64 || story.contentIv;
        if (!unlocked?.ok || !unlocked?.payload?.keyB64 || !ivB64) {
          settled = true;
          const reason =
            unlocked?.reason === 'no-secret'
              ? 'Sealed status — your local keys do not match (re-import keys.txt)'
              : 'Sealed status — no envelope for your keys';
          setBlockedReason(reason);
          return;
        }
      }

      setLoadPhase('download');
      const blob = await resolveStoryMediaBlob(story, currentUserId, {
        signal: abortController.signal,
        precomputedUnlock: unlocked,
        onDownloadProgress: (evt) => {
          if (!evt.total) return;
          setDownloadPct(Math.min(99, Math.round((evt.loaded / evt.total) * 100)));
        },
      });

      if (abortController.signal.aborted) return;

      setLoadPhase('decrypt');
      setDownloadPct(100);
      await new Promise((r) => requestAnimationFrame(() => r()));
      if (abortController.signal.aborted) return;

      objectUrl = storyMediaCache.get(cacheKey) || URL.createObjectURL(blob);
      if (!storyMediaCache.has(cacheKey)) storyMediaCache.set(cacheKey, objectUrl);
      settled = true;
      setMediaUrl(objectUrl);
      setMediaBlob(blob);
      setLoadPhase('');
      markStartedPlaying();
    })().catch((err) => {
      if (abortController.signal.aborted) return;
      if (err?.name === 'CanceledError' || err?.name === 'AbortError') return;

      settled = true;
      setMediaUrl(null);
      setMediaBlob(null);
      setLoadPhase('');

      if (story.sealed) {
        const status = err?.response?.status;
        if (status === 403) {
          setBlockedReason('Sealed status — no envelope for your keys');
        } else if (status === 404) {
          setBlockedReason(
            isOwn
              ? 'This status file is missing from storage — delete it and post again'
              : 'Status media is missing on the server'
          );
        } else if (status === 502) {
          setBlockedReason('Could not reach status storage — try again in a moment');
        } else if (err.code === 'ECONNABORTED' || /timeout/i.test(String(err.message || ''))) {
          setBlockedReason('Status download timed out — try again');
        } else if (err.message?.includes('No decryption key')) {
          setBlockedReason('Sealed status — no envelope for your keys');
        } else {
          setBlockedReason('Could not decrypt this sealed status');
        }
      } else {
        setBlockedReason(
          err?.response?.status === 404
            ? isOwn
              ? 'This status file is missing from storage — delete it and post again'
              : 'Status media is missing on the server'
            : err.code === 'ECONNABORTED' || /timeout/i.test(String(err.message || ''))
              ? 'Status download timed out — try again'
              : 'Failed to load status media'
        );
      }
    });

    return () => {
      clearTimeout(slowTimer);
      clearTimeout(failSafeTimer);
      abortController.abort();
      if (objectUrl && !usedCache) {
        const key = cacheKeyForStory(story);
        if (storyMediaCache.get(key) !== objectUrl) URL.revokeObjectURL(objectUrl);
      }
    };
  }, [story?.id, story?.sealed, story?.contentIv, story?.mimetype, currentUserId, isOwn, onMarkViewed]);

  // Pause / resume HTML5 video/audio when viewer pauses
  useEffect(() => {
    const el = story?.mediaType === 'video' ? videoElRef.current : audioElRef.current;
    if (!el || !mediaUrl) return;
    if (isPaused) {
      if (!el.paused) el.pause();
    } else if (el.paused) {
      el.play().catch(() => {});
    }
  }, [isPaused, mediaUrl, story?.mediaType]);

  // Progress timer (image/text 5s, video/audio own duration capped at 30s)
  useEffect(() => {
    if (!story || isPaused) return undefined;

    let rafId;
    let lastTs = performance.now();

    function tick(now) {
      const dt = Math.max(0, now - lastTs);
      lastTs = now;
      elapsedMsRef.current += dt;
      const pct = Math.min(1, elapsedMsRef.current / durationMs);
      setProgress(pct);
      if (pct >= 1) {
        goNext();
        return;
      }
      rafId = requestAnimationFrame(tick);
    }

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [story?.id, isPaused, durationMs, goNext]);

  // Prefetch next 1–2 items AND first unviewed item of next contact in queue
  useEffect(() => {
    if (!mediaUrl && !blockedReason) return undefined;
    if (!activeGroup) return undefined;

    const controllers = [];
    const toPrefetch = [activeGroup.items[index + 1], activeGroup.items[index + 2]].filter(Boolean);
    if (index >= activeGroup.items.length - 1 && groupIndex < viewerQueue.length - 1) {
      const nextContact = viewerQueue[groupIndex + 1];
      const nextIdx = getFirstUnviewedIndex ? getFirstUnviewedIndex(nextContact) : 0;
      if (nextContact?.items?.[nextIdx]) toPrefetch.push(nextContact.items[nextIdx]);
    }

    let cancelled = false;
    (async () => {
      for (const nextStory of toPrefetch) {
        if (cancelled) return;
        if (nextStory.viewOnce) continue;
        if (!viewerCanSeeStory(nextStory, currentUserId)) continue;
        const nextCacheKey = cacheKeyForStory(nextStory);
        if (storyMediaBlobCache.has(nextCacheKey)) continue;
        const abortController = new AbortController();
        controllers.push(abortController);
        try {
          await resolveStoryMediaBlob(nextStory, currentUserId, {
            signal: abortController.signal,
          });
        } catch {
          // Best-effort prefetch
        }
      }
    })();

    return () => {
      cancelled = true;
      for (const c of controllers) c.abort();
    };
  }, [
    index,
    groupIndex,
    activeGroup,
    viewerQueue,
    currentUserId,
    mediaUrl,
    blockedReason,
    getFirstUnviewedIndex,
  ]);

  // Own status viewers sync (Socket.IO + REST fallback)
  useEffect(() => {
    if (!isOwn || !story?.id) return undefined;
    const socket = getSocket();

    if (!socket) {
      const interval = setInterval(() => {
        client
          .get(`/stories/${story.id}/viewers`)
          .then((res) => {
            setViewerCount(res.data?.data?.viewerCount || 0);
            setViewers(res.data?.data?.viewers || []);
            setViewersHidden(Boolean(res.data?.data?.viewersHidden));
            setViewersHiddenReason(res.data?.data?.viewersHiddenReason || '');
          })
          .catch(() => {});
      }, 8000);
      return () => clearInterval(interval);
    }

    function onViewed(payload) {
      if (String(payload.storyId) !== String(story.id)) return;
      setViewerCount(payload.viewerCount);
      if (payload.anonymous || !payload.viewer) return;
      setViewers((prev) => {
        const existing = prev.find((v) => v.id === payload.viewer.id);
        return [
          {
            ...payload.viewer,
            viewedAt: payload.viewedAt,
            // story:viewed carries no reaction; keep the one we already know about.
            reaction: payload.viewer.reaction ?? existing?.reaction ?? null,
          },
          ...prev.filter((v) => v.id !== payload.viewer.id),
        ];
      });
    }
    function onReacted(payload) {
      if (String(payload.storyId) !== String(story.id)) return;
      setViewers((prev) =>
        prev.map((v) =>
          String(v.id) === String(payload.viewerId) ? { ...v, reaction: payload.emoji } : v
        )
      );
    }
    socket.on('story:viewed', onViewed);
    socket.on('story:reacted', onReacted);
    return () => {
      socket.off('story:viewed', onViewed);
      socket.off('story:reacted', onReacted);
    };
  }, [story?.id, isOwn]);

  useEffect(() => {
    setViewerCount(0);
    setViewers([]);
    setViewersHidden(false);
    setViewersHiddenReason('');
    if (!isOwn || !story?.id) return undefined;
    let cancelled = false;
    client
      .get(`/stories/${story.id}/viewers`)
      .then((res) => {
        if (cancelled) return;
        setViewerCount(res.data?.data?.viewerCount || 0);
        setViewers(res.data?.data?.viewers || []);
        setViewersHidden(Boolean(res.data?.data?.viewersHidden));
        setViewersHiddenReason(res.data?.data?.viewersHiddenReason || '');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [story?.id, isOwn]);

  useEffect(() => {
    if (!viewersOpen || !isOwn || !story?.id) return undefined;
    let cancelled = false;
    client
      .get(`/stories/${story.id}/viewers`)
      .then((res) => {
        if (cancelled) return;
        setViewerCount(res.data?.data?.viewerCount || 0);
        setViewers(res.data?.data?.viewers || []);
        setViewersHidden(Boolean(res.data?.data?.viewersHidden));
        setViewersHiddenReason(res.data?.data?.viewersHiddenReason || '');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [viewersOpen, isOwn, story?.id]);

  useImperativeHandle(
    ref,
    () => ({
      next: goNext,
      prev: goPrev,
      pause: () => setIsHolding(true),
      resume: () => setIsHolding(false),
      close: () => onClose?.(),
      openViewers: () => {
        if (isOwn) setViewersOpen(true);
      },
    }),
    [goNext, goPrev, onClose, isOwn]
  );

  // Keyboard navigation
  useEffect(() => {
    function onKey(e) {
      if (confirmDelete || reportOpen) return;
      const tag = document.activeElement?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if (e.key === 'Escape') {
        if (viewersOpen) setViewersOpen(false);
        else if (stickerPickerOpen) setStickerPickerOpen(false);
        else if (reactionBarOpen) setReactionBarOpen(false);
        else if (menuOpen) setMenuOpen(false);
        else onClose?.();
        return;
      }
      if (typing) return;

      if (e.key === 'ArrowRight') goNext();
      if (e.key === 'ArrowLeft') goPrev();
      if (e.key === ' ') {
        e.preventDefault();
        setIsHolding((h) => !h);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goNext, goPrev, onClose, confirmDelete, reportOpen, viewersOpen, menuOpen]);

  // Gesture handling: tap left/right, long-press pause + hide UI, swipe down close, swipe up reply/viewers
  const pointerStateRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    startAt: 0,
    holdTimer: null,
    held: false,
    moved: false,
  });
  const lastTapAtRef = useRef(0);
  const singleTapTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (pointerStateRef.current.holdTimer) clearTimeout(pointerStateRef.current.holdTimer);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    };
  }, []);

  function handleStagePointerDown(e) {
    if (e.button && e.button !== 0) return;
    if (
      e.target.closest(
        'button, a, input, textarea, select, .story-viewer-menu, .story-reply-bar, .story-viewer-chrome-top, .story-viewer-chrome-bottom'
      )
    ) {
      return;
    }
    if (menuOpen) setMenuOpen(false);

    const ps = pointerStateRef.current;
    ps.active = true;
    ps.startX = e.clientX;
    ps.startY = e.clientY;
    ps.startAt = Date.now();
    ps.held = false;
    ps.moved = false;

    if (ps.holdTimer) clearTimeout(ps.holdTimer);
    ps.holdTimer = setTimeout(() => {
      ps.held = true;
      setIsHolding(true);
    }, 200);
  }

  function handleStagePointerMove(e) {
    const ps = pointerStateRef.current;
    if (!ps.active) return;
    const dx = e.clientX - ps.startX;
    const dy = e.clientY - ps.startY;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      ps.moved = true;
      if (ps.holdTimer) {
        clearTimeout(ps.holdTimer);
        ps.holdTimer = null;
      }
      if (dy > 0 && Math.abs(dy) > Math.abs(dx)) {
        setDragOffsetY(Math.min(dy, 220));
      }
    }
  }

  function handleStagePointerUp(e) {
    const ps = pointerStateRef.current;
    if (!ps.active) return;
    ps.active = false;
    if (ps.holdTimer) {
      clearTimeout(ps.holdTimer);
      ps.holdTimer = null;
    }

    const dx = e.clientX - ps.startX;
    const dy = e.clientY - ps.startY;
    setDragOffsetY(0);

    if (ps.held) {
      ps.held = false;
      setIsHolding(false);
      return;
    }

    // Swipe down -> close
    if (dy > 80 && Math.abs(dy) > Math.abs(dx)) {
      onClose?.();
      return;
    }

    // Swipe up -> viewers sheet (own) or open reaction/reply bar (others)
    if (dy < -60 && Math.abs(dy) > Math.abs(dx)) {
      if (isOwn) {
        setViewersOpen(true);
      } else {
        setReactionBarOpen(true);
        if (story?.allowReplies !== false) {
          replyInputRef.current?.focus();
        }
      }
      return;
    }

    if (ps.moved) return;

    // Tap left (< 35%) = previous, tap right (>= 35%) = next; double-tap = react 😍
    const now = Date.now();
    if (!isOwn && now - lastTapAtRef.current < 260) {
      lastTapAtRef.current = 0;
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      handleReact('😍');
      return;
    }
    lastTapAtRef.current = now;

    const rect = e.currentTarget.getBoundingClientRect();
    const tappedLeft = e.clientX - rect.left < rect.width * 0.35;

    if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    singleTapTimerRef.current = setTimeout(() => {
      singleTapTimerRef.current = null;
      if (tappedLeft) goPrev();
      else goNext();
    }, isOwn ? 0 : 210);
  }

  function handleStagePointerCancel() {
    const ps = pointerStateRef.current;
    ps.active = false;
    ps.held = false;
    if (ps.holdTimer) {
      clearTimeout(ps.holdTimer);
      ps.holdTimer = null;
    }
    setDragOffsetY(0);
    setIsHolding(false);
  }

  async function confirmDeleteStory() {
    if (deleting || !story) return;
    try {
      setDeleting(true);
      await client.delete(`/stories/${story.id}`);
      setConfirmDelete(false);
      const remainingItems = activeGroup.items.filter((i) => String(i.id) !== String(story.id));
      if (remainingItems.length > 0) {
        setViewerQueue((prev) =>
          prev.map((g, gi) => (gi === groupIndex ? { ...g, items: remainingItems } : g))
        );
        setIndex((i) => Math.min(i, remainingItems.length - 1));
        onDeleted?.({ keepOpen: true });
      } else {
        onDeleted?.({ keepOpen: false });
      }
    } catch (err) {
      onError?.(err.response?.data?.error || err.message || 'Failed to delete status');
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  }

  const replyOutboxList = pendingReplies ?? localReplyOutbox;

  const upsertReplyOutbox = useCallback(
    (entry) => {
      if (!entry?.id) return;
      if (onUpsertReplyOutbox) {
        onUpsertReplyOutbox(entry);
        return;
      }
      setLocalReplyOutbox((prev) => {
        const idx = prev.findIndex((p) => p.id === entry.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = { ...next[idx], ...entry };
          return next;
        }
        return [...prev, entry];
      });
    },
    [onUpsertReplyOutbox]
  );

  const removeReplyOutbox = useCallback(
    (id) => {
      if (!id) return;
      if (onRemoveReplyOutbox) {
        onRemoveReplyOutbox(id);
        return;
      }
      setLocalReplyOutbox((prev) => prev.filter((p) => p.id !== id));
    },
    [onRemoveReplyOutbox]
  );

  function notifyReplySent(message = 'Reply sent') {
    if (replySentTimerRef.current) clearTimeout(replySentTimerRef.current);
    setReplySentFlash(message);
    showToast(message, 'success', 2500);
    replySentTimerRef.current = setTimeout(() => {
      setReplySentFlash('');
      replySentTimerRef.current = null;
    }, 2500);
  }

  function isRetryableReplyError(err) {
    const status = err?.response?.status;
    return !status || status === 408 || status === 429 || status >= 500;
  }

  async function sendSealedStoryDm({
    clientMessageId,
    recipientId,
    payloadObj,
    attachmentId,
  }) {
    const owner = users.find((u) => String(u.id) === String(recipientId));
    const ownerKeys = (owner?.publicKeys || []).filter(Boolean);
    if (!ownerKeys.length) {
      throw new Error("Can't reply — missing this user's encryption keys");
    }

    const selfKeySet = getCurrentKeySet(currentUserId);
    const selfKeys = selfKeySet.map((k) => k.publicKey).filter(Boolean);
    if (!selfKeys.length) {
      throw new Error('Import your encryption keys before replying');
    }

    const payload = JSON.stringify(payloadObj);
    const forRecipient = sealMessage(payload, pickRandom(ownerKeys));
    const forSender = sealMessage(payload, pickRandom(selfKeys));

    const body = {
      to: String(recipientId),
      forRecipient,
      forSender,
      clientMessageId,
      replyToStory: payloadObj.storyId,
    };
    if (attachmentId) body.attachmentId = attachmentId;

    await saveOfflineMessage(currentUserId, {
      id: clientMessageId,
      type: 'dm',
      conversationId: String(recipientId),
      conversationKey: `dm:${recipientId}`,
      displayText: payload,
      payload: body,
    }).catch(() => {});

    const { data } = await client.post('/messages', body);
    await removeOfflineMessage(currentUserId, clientMessageId).catch(() => {});
    onReplySent?.(data?.data, payload);
    return data?.data;
  }

  async function handleSendReply(retryText, retryClientId, storySnapshot) {
    const targetStory = storySnapshot || story;
    const text = (typeof retryText === 'string' ? retryText : replyText).trim();
    if (!text || sendingReply || !targetStory) return;

    const clientMessageId = retryClientId || crypto.randomUUID();
    const recipientId = String(targetStory.user?.id || activeGroup?.user?.id || '');
    const payloadObj = {
      type: 'story_reply',
      storyId: targetStory.id,
      mediaType: targetStory.mediaType,
      caption: targetStory.caption || null,
      text,
    };

    if (!retryText) {
      setReplyText('');
      if (replyInputRef.current) replyInputRef.current.style.height = 'auto';
      replyInputRef.current?.blur();
    }

    upsertReplyOutbox({
      id: clientMessageId,
      storyId: targetStory.id,
      recipientId,
      label: text.length > 32 ? `${text.slice(0, 32)}…` : text,
      status: 'pending',
      error: '',
    });

    try {
      setSendingReply(true);
      upsertReplyOutbox({ id: clientMessageId, status: 'sending', error: '' });
      await sendSealedStoryDm({ clientMessageId, recipientId, payloadObj });
      removeReplyOutbox(clientMessageId);
      notifyReplySent('Reply sent');
    } catch (err) {
      if (!isRetryableReplyError(err)) {
        await removeOfflineMessage(currentUserId, clientMessageId).catch(() => {});
      }
      const msg = err.response?.data?.error || err.message || 'Failed to send reply';
      upsertReplyOutbox({
        id: clientMessageId,
        storyId: targetStory.id,
        recipientId,
        label: text.length > 32 ? `${text.slice(0, 32)}…` : text,
        status: 'failed',
        error: msg,
        retry: () => handleSendReply(text, clientMessageId, targetStory),
      });
      onError?.(msg);
    } finally {
      setSendingReply(false);
    }
  }

  function autoGrow(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }

  function handleReplyKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendReply();
    }
  }

  async function sendStoryReplyMedia(
    file,
    { plainBytes, mediaKind = 'file', clientMessageId: retryClientId, storySnapshot } = {}
  ) {
    const targetStory = storySnapshot || story;
    if (sendingReply || !targetStory) return;

    const clientMessageId = retryClientId || crypto.randomUUID();
    const recipientId = String(targetStory.user?.id || activeGroup?.user?.id || '');
    const kindLabel =
      mediaKind === 'voice'
        ? 'Voice reply'
        : mediaKind === 'gif'
          ? 'GIF reply'
          : mediaKind === 'image'
            ? 'Photo reply'
            : mediaKind === 'video'
              ? 'Video reply'
              : 'Media reply';

    upsertReplyOutbox({
      id: clientMessageId,
      storyId: targetStory.id,
      recipientId,
      label: kindLabel,
      status: 'pending',
      error: '',
    });

    try {
      setSendingReply(true);
      upsertReplyOutbox({ id: clientMessageId, status: 'sending', error: '' });

      const owner = users.find((u) => String(u.id) === recipientId);
      const ownerKeys = (owner?.publicKeys || []).filter(Boolean);
      if (!ownerKeys.length) {
        throw new Error("Can't reply — missing this user's encryption keys");
      }
      const selfKeySet = getCurrentKeySet(currentUserId);
      const selfKeys = selfKeySet.map((k) => k.publicKey).filter(Boolean);
      if (!selfKeys.length) {
        throw new Error('Import your encryption keys before replying');
      }

      const recipientPublicKey = pickRandom(ownerKeys);
      const myPublicKey = pickRandom(selfKeys);

      let attachmentId;
      if (file) {
        const fileBytes = plainBytes || new Uint8Array(await file.arrayBuffer());
        const forRecipientFile = sealBytes(fileBytes, recipientPublicKey);
        const forSenderFile = sealBytes(fileBytes, myPublicKey);
        const mimeType = file.type || 'application/octet-stream';
        const recipientBlob = new Blob([forRecipientFile.cipherBytes], { type: mimeType });
        const senderBlob = new Blob([forSenderFile.cipherBytes], { type: mimeType });

        const initRes = await client.post('/attachments/init', {
          recipientId,
          filename: file.name,
          mimetype: mimeType,
          size: recipientBlob.size,
          nonce: forRecipientFile.nonce,
          ephemeralPublicKey: forRecipientFile.ephemeralPublicKey,
          targetPublicKey: forRecipientFile.targetPublicKey,
          forSenderNonce: forSenderFile.nonce,
          forSenderEphemeralPublicKey: forSenderFile.ephemeralPublicKey,
          forSenderTargetPublicKey: forSenderFile.targetPublicKey,
        });
        const { pendingUploadId, sender } = initRes.data.data;

        async function putCiphertext(blob, filename, slot) {
          const formData = new FormData();
          formData.append('file', blob, filename);
          await client.put(`/attachments/pending/${pendingUploadId}/bytes?slot=${slot}`, formData);
          return undefined;
        }

        const recipientDirectUploadId = await putCiphertext(recipientBlob, file.name, 'recipient');
        const senderDirectUploadId = sender
          ? await putCiphertext(senderBlob, file.name, 'sender')
          : undefined;

        const finalizeRes = await client.post('/attachments/finalize', {
          pendingUploadId,
          recipientDirectUploadId,
          senderDirectUploadId,
        });
        attachmentId = finalizeRes.data.data.id;
      }

      const payloadObj = {
        type: 'story_reply',
        storyId: targetStory.id,
        mediaType: targetStory.mediaType,
        caption: targetStory.caption || null,
        text: '',
        replyMediaKind: mediaKind,
      };

      await sendSealedStoryDm({
        clientMessageId,
        recipientId,
        payloadObj,
        attachmentId,
      });

      removeReplyOutbox(clientMessageId);
      setGifPickerOpen(false);
      setGifQuery('');
      setGifResults([]);
      notifyReplySent(`${kindLabel} sent`);
    } catch (err) {
      if (!isRetryableReplyError(err)) {
        await removeOfflineMessage(currentUserId, clientMessageId).catch(() => {});
      }
      const msg = err.response?.data?.error || err.message || 'Failed to send reply';
      upsertReplyOutbox({
        id: clientMessageId,
        storyId: targetStory.id,
        recipientId,
        label: kindLabel,
        status: 'failed',
        error: msg,
        retry: () =>
          sendStoryReplyMedia(file, {
            plainBytes,
            mediaKind,
            clientMessageId,
            storySnapshot: targetStory,
          }),
      });
      onError?.(msg);
    } finally {
      setSendingReply(false);
    }
  }

  function handleReplyFileChange(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const kind = file.type.startsWith('video/')
      ? 'video'
      : file.type.startsWith('audio/')
        ? 'audio'
        : 'image';
    sendStoryReplyMedia(file, { mediaKind: kind });
  }

  function clearReplyRecordingResources() {
    if (replyRecordTimerRef.current) {
      clearInterval(replyRecordTimerRef.current);
      replyRecordTimerRef.current = null;
    }
    if (replyMediaStreamRef.current) {
      replyMediaStreamRef.current.getTracks().forEach((t) => t.stop());
      replyMediaStreamRef.current = null;
    }
    replyMediaRecorderRef.current = null;
    replyRecordChunksRef.current = [];
    setReplyRecordSeconds(0);
    setReplyRecording(false);
  }

  async function startReplyVoiceRecording() {
    if (replyRecording || sendingReply) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      onError?.('Voice notes are not supported in this browser');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      replyMediaStreamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      replyMediaRecorderRef.current = recorder;
      replyRecordChunksRef.current = [];
      replyRecordStartedAtRef.current = Date.now();

      recorder.ondataavailable = (event) => {
        if (event.data?.size > 0) replyRecordChunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        clearReplyRecordingResources();
        onError?.('Voice recording failed');
      };
      recorder.onstop = async () => {
        const chunks = replyRecordChunksRef.current.slice();
        const type = (recorder.mimeType || 'audio/webm').split(';')[0];
        clearReplyRecordingResources();
        if (!chunks.length) return;
        const blob = new Blob(chunks, { type: type || 'audio/webm' });
        if (blob.size < 256) return;
        const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
        const file = new File([blob], `story-reply-voice-${Date.now()}.${ext}`, {
          type: type || 'audio/webm',
        });
        const plainBytes = new Uint8Array(await blob.arrayBuffer());
        sendStoryReplyMedia(file, { plainBytes, mediaKind: 'voice' });
      };

      recorder.start(200);
      setReplyRecording(true);
      setReplyRecordSeconds(0);
      replyRecordTimerRef.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - replyRecordStartedAtRef.current) / 1000);
        setReplyRecordSeconds(elapsed);
        if (elapsed >= 60) stopReplyVoiceRecording();
      }, 200);
    } catch {
      clearReplyRecordingResources();
      onError?.('Microphone permission is required for voice notes');
    }
  }

  function stopReplyVoiceRecording() {
    const recorder = replyMediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') {
      clearReplyRecordingResources();
      return;
    }
    recorder.stop();
  }

  useEffect(() => {
    return () => {
      if (replyRecordTimerRef.current) clearInterval(replyRecordTimerRef.current);
      if (replyMediaStreamRef.current) {
        replyMediaStreamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  async function searchGifs(q) {
    setGifLoading(true);
    try {
      const { data } = await client.get('/gifs/search', { params: { q } });
      setGifResults(data.data || []);
    } catch {
      setGifResults([]);
    } finally {
      setGifLoading(false);
    }
  }

  useEffect(() => {
    if (!gifPickerOpen) return undefined;
    const q = gifQuery.trim() || 'reaction';
    const timer = setTimeout(() => searchGifs(q), 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gifPickerOpen, gifQuery]);

  async function handleReact(emoji, retryClientId, storySnapshot) {
    const targetStory = storySnapshot || story;
    if (reacting || !targetStory || isOwn) return;

    const prevReaction = myReactionsMap[targetStory.id] ?? targetStory.myReaction ?? null;
    const clientMessageId = retryClientId || crypto.randomUUID();
    const recipientId = String(targetStory.user?.id || activeGroup?.user?.id || '');
    const payloadObj = {
      type: 'story_reaction',
      storyId: targetStory.id,
      mediaType: targetStory.mediaType,
      emoji,
    };

    try {
      setReacting(true);
      setReactionPickerOpen(false);
      setMyReactionsMap((prev) => ({ ...prev, [targetStory.id]: emoji }));
      await reactToStory(targetStory.id, emoji);
      setBurst(emoji);
      setTimeout(() => setBurst(null), 700);
      setReactionBarOpen(false);

      // Best-effort DM notification to status owner (if E2E keys are present)
      sendSealedStoryDm({ clientMessageId, recipientId, payloadObj }).catch(() => {
        removeOfflineMessage(currentUserId, clientMessageId).catch(() => {});
      });
    } catch (err) {
      setMyReactionsMap((prev) => ({ ...prev, [targetStory.id]: prevReaction }));
      const msg = err.response?.data?.error || err.message || 'Failed to react';
      onError?.(msg);
    } finally {
      setReacting(false);
    }
  }

  async function handleSendStickerReply(sticker) {
    if (!sticker || sendingReply || !story || isOwn) return;
    const clientMessageId = crypto.randomUUID();
    const recipientId = String(story.user?.id || activeGroup?.user?.id || '');
    const payloadObj = {
      type: 'story_reply',
      storyId: story.id,
      mediaType: story.mediaType,
      caption: story.caption || story.textContent || null,
      replyMediaKind: 'sticker',
      sticker: {
        id: sticker.id,
        emoji: sticker.emoji,
        label: sticker.label,
        bg: sticker.bg,
      },
    };

    setStickerPickerOpen(false);
    setReactionBarOpen(false);
    upsertReplyOutbox({
      id: clientMessageId,
      storyId: story.id,
      recipientId,
      label: `Sticker ${sticker.emoji}`,
      status: 'sending',
      error: '',
    });

    try {
      setSendingReply(true);
      await sendSealedStoryDm({ clientMessageId, recipientId, payloadObj });
      removeReplyOutbox(clientMessageId);
      notifyReplySent('Sticker sent');
    } catch (err) {
      if (!isRetryableReplyError(err)) {
        await removeOfflineMessage(currentUserId, clientMessageId).catch(() => {});
      }
      const msg = err.response?.data?.error || err.message || 'Failed to send sticker';
      upsertReplyOutbox({
        id: clientMessageId,
        storyId: story.id,
        recipientId,
        label: `Sticker ${sticker.emoji}`,
        status: 'failed',
        error: msg,
        retry: () => handleSendStickerReply(sticker),
      });
      onError?.(msg);
    } finally {
      setSendingReply(false);
    }
  }

  const emojiResults = useMemo(
    () => (emojiQuery.trim() ? searchEmojis(emojiQuery, 60) : COMPOSER_EMOJIS.slice(0, 60)),
    [emojiQuery]
  );
  const reactionResults = useMemo(
    () => (reactionQuery.trim() ? searchEmojis(reactionQuery, 60) : COMPOSER_EMOJIS.slice(0, 60)),
    [reactionQuery]
  );

  function insertEmoji(emoji) {
    setReplyText((t) => t + emoji);
  }

  async function handleReshareStory() {
    if (resharing || !story) return;
    if (!mediaBlob && !mediaUrl) {
      showToast('Status media is still loading...', 'info');
      return;
    }
    try {
      setResharing(true);
      let file;
      const ext =
        story.mediaType === 'video' ? 'mp4' : story.mediaType === 'audio' ? 'webm' : 'jpg';
      const defaultMime =
        story.mediaType === 'video'
          ? 'video/mp4'
          : story.mediaType === 'audio'
            ? 'audio/webm'
            : 'image/jpeg';

      if (mediaBlob) {
        file = new File([mediaBlob], `reshare-${story.id}.${ext}`, {
          type: mediaBlob.type || defaultMime,
        });
      } else {
        const resp = await fetch(mediaUrl);
        const b = await resp.blob();
        file = new File([b], `reshare-${story.id}.${ext}`, {
          type: b.type || defaultMime,
        });
      }

      onClose?.();
      onReshareStory?.(file);
    } catch (err) {
      showToast(err?.message || 'Failed to prepare status for reshare', 'error');
    } finally {
      setResharing(false);
    }
  }

  async function handleShareStory() {
    if (!story) return;
    try {
      const shareUrl = `${window.location.origin}/chat?story=${story.id}`;
      const shareTitle = `${ownerDisplayName}'s status on QuantumChat`;
      const shareText = story.caption
        ? `Check out this status: "${story.caption}"`
        : 'Check out this status on QuantumChat!';

      if (typeof navigator !== 'undefined' && navigator.share) {
        try {
          await navigator.share({ title: shareTitle, text: shareText, url: shareUrl });
          showToast('Status shared!', 'success');
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }

      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        showToast('Status link copied to clipboard!', 'success');
      } else {
        showToast(shareUrl, 'info', 4000);
      }
    } catch {
      showToast('Could not copy status link', 'error');
    }
  }

  async function handleSubmitReport() {
    if (!activeGroup?.user?.id || reportBusy) return;
    setReportBusy(true);
    try {
      await submitReport(activeGroup.user.id, reportReason, reportDetails.trim());
      setReportOpen(false);
      setReportDetails('');
      showToast('Report submitted confidentially', 'success');
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to submit report', 'error');
    } finally {
      setReportBusy(false);
    }
  }

  if (!story) return null;

  const dragStyle =
    !prefersReducedMotion && dragOffsetY > 0
      ? {
          transform: `translateY(${dragOffsetY}px)`,
          opacity: Math.max(0.45, 1 - dragOffsetY / 360),
        }
      : undefined;

  return createPortal(
    <div
      className="story-viewer-overlay story-viewer-fullscreen"
      role="dialog"
      aria-modal="true"
      aria-label={`${ownerDisplayName}'s status`}
      onClick={onClose}
    >
      <div
        className={`story-viewer${isHolding ? ' ui-hidden' : ''}`}
        style={dragStyle}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerCancel}
      >
        {/* Top segmented progress bars */}
        <div className="story-viewer-chrome-top">
          <div className="story-viewer-progress" aria-label={`Status ${index + 1} of ${activeGroup.items.length}`}>
            {activeGroup.items.map((s, i) => {
              const fillPct = i < index ? 100 : i > index ? 0 : Math.round(progress * 1000) / 10;
              return (
                <div key={s.id} className="story-progress-track">
                  <div
                    className="story-progress-fill"
                    style={{ width: `${fillPct}%` }}
                  />
                </div>
              );
            })}
          </div>

          <div className="story-viewer-top">
            <div className="story-viewer-user">
              <button
                type="button"
                className="story-viewer-back-btn"
                onClick={onClose}
                aria-label="Close status viewer"
                title="Close"
              >
                <ChevronLeft size={22} strokeWidth={2.3} aria-hidden="true" />
              </button>
              <UserAvatar
                userId={activeGroup.user?.id}
                name={ownerDisplayName}
                hasAvatar={activeGroup.user?.hasAvatar}
                size="sm"
              />
              <div className="story-viewer-user-text">
                <span>{ownerDisplayName}</span>
                <span className="story-viewer-user-meta">
                  {formatStatusTimestamp(story.createdAt)}
                  {isOwn ? ` · ${formatRemaining(story.expiresAt)}` : ''}
                </span>
              </div>
              {story.sealed ? <span className="story-sealed-badge">Sealed X5</span> : null}
            </div>

            <div className="story-viewer-top-actions">
              <div className="story-viewer-menu-wrap">
                <button
                  type="button"
                  className="story-viewer-menu-btn"
                  aria-label="Status options"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((v) => !v)}
                >
                  <MoreVertical size={19} strokeWidth={2.2} aria-hidden="true" />
                </button>
                {menuOpen && (
                  <div className="story-viewer-menu" role="menu" aria-label="Status options">
                    {!isOwn ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMenuOpen(false);
                            onToggleMute?.(activeGroup.user?.id, !isMutedOwner);
                            showToast(
                              isMutedOwner
                                ? `Unmuted ${ownerDisplayName}'s status`
                                : `Muted ${ownerDisplayName}'s status`,
                              'info'
                            );
                          }}
                        >
                          {isMutedOwner ? (
                            <>
                              <Volume2 size={16} aria-hidden="true" /> Unmute status
                            </>
                          ) : (
                            <>
                              <VolumeX size={16} aria-hidden="true" /> Mute status
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMenuOpen(false);
                            handleReshareStory();
                          }}
                        >
                          <Repeat2 size={16} aria-hidden="true" /> Reshare to my status
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMenuOpen(false);
                            handleShareStory();
                          }}
                        >
                          <Share2 size={16} aria-hidden="true" /> Share link
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="danger"
                          onClick={() => {
                            setMenuOpen(false);
                            setReportOpen(true);
                          }}
                        >
                          <Flag size={16} aria-hidden="true" /> Report status
                        </button>
                      </>
                    ) : (
                      <>
                        {story.status === 'published' &&
                        !story.viewOnce &&
                        new Date(story.expiresAt).getTime() > Date.now() ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMenuOpen(false);
                              onShareStory?.(story);
                            }}
                          >
                            <Share2 size={16} aria-hidden="true" /> Share to chat
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="menuitem"
                          disabled={!mediaUrl}
                          onClick={() => {
                            setMenuOpen(false);
                            setSaveHighlightOpen(true);
                          }}
                        >
                          <BookmarkPlus size={16} aria-hidden="true" /> Save to highlight
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="danger"
                          onClick={() => {
                            setMenuOpen(false);
                            setConfirmDelete(true);
                          }}
                        >
                          <Trash2 size={16} aria-hidden="true" /> Delete status
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="story-viewer-close-btn"
                onClick={onClose}
                aria-label="Close"
                title="Close"
              >
                <X size={19} strokeWidth={2.4} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        {/* Main fullscreen media stage */}
        <div className="story-viewer-media">
          {blockedReason && (
            <div className="story-decrypt-error" role="alert">
              <p className="story-decrypt-error-title">Can’t open this status</p>
              <p>{blockedReason}</p>
            </div>
          )}
          {!blockedReason && !mediaUrl && (
            <div className="story-media-loading" aria-live="polite">
              <div className="skeleton skeleton-line story-media-loading-bar" />
              <p className="empty-hint">
                {loadPhase === 'decrypt'
                  ? 'Decrypting…'
                  : downloadPct != null && downloadPct > 0
                    ? `Downloading… ${downloadPct}%`
                    : slowLoad
                      ? 'Still loading — this one is taking longer than usual'
                      : 'Loading status…'}
              </p>
            </div>
          )}
          {mediaUrl && (story.mediaType === 'image' || story.mediaType === 'text') && (
            <img
              src={mediaUrl}
              alt={story.caption || `${ownerDisplayName}'s ${story.mediaType} status`}
              draggable={false}
            />
          )}
          {mediaUrl && story.mediaType === 'video' && (
            <video
              ref={videoElRef}
              src={mediaUrl}
              autoPlay
              playsInline
              onLoadedMetadata={(e) => {
                const dur = e.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) {
                  setVideoDurationMs(Math.min(dur * 1000, MAX_VIDEO_DURATION_MS));
                }
              }}
              onEnded={goNext}
            />
          )}
          {mediaUrl && story.mediaType === 'audio' && (
            <div className="story-audio-stage">
              <audio
                ref={audioElRef}
                src={mediaUrl}
                autoPlay
                controls
                onLoadedMetadata={(e) => {
                  const dur = e.currentTarget.duration;
                  if (Number.isFinite(dur) && dur > 0) {
                    setVideoDurationMs(Math.min(dur * 1000, MAX_VIDEO_DURATION_MS));
                  }
                }}
                onEnded={goNext}
              />
            </div>
          )}
          {burst && <span className="story-reaction-burst" aria-hidden="true">{burst}</span>}

          {story.caption && story.captionMode === 'free' && story.captionStyle && (
            <StoryCaptionOverlay caption={story.caption} style={story.captionStyle} editable={false} />
          )}
        </div>

        {/* Bottom chrome: caption, mentions, viewers / reply bar */}
        <div className="story-viewer-chrome-bottom">
          {story.caption && story.captionMode !== 'free' && (
            <p className="story-caption">{story.caption}</p>
          )}
          {Array.isArray(story.mentions) && story.mentions.length > 0 && (
            <p className="story-mentions-line">
              with{' '}
              {story.mentions.map((m, i) => (
                <span key={m.user.id} className="mention-chip">
                  {m.visibility === 'hidden' ? '🔒 ' : ''}@{m.user.username}
                  {i < story.mentions.length - 1 ? ', ' : ''}
                </span>
              ))}
            </p>
          )}

          {isOwn && (
            <div className="story-viewer-actions">
              <div className="story-viewer-actions-left">
                <button
                  type="button"
                  className="story-viewers-btn"
                  onClick={() => setViewersOpen(true)}
                  aria-label={`Viewed by ${viewerCount}`}
                >
                  <Eye size={18} strokeWidth={2} aria-hidden="true" />
                  <span>{viewerCount}</span>
                </button>
                <button
                  type="button"
                  className="story-highlight-btn"
                  disabled={!mediaUrl}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSaveHighlightOpen(true);
                  }}
                >
                  <BookmarkPlus size={16} strokeWidth={2} aria-hidden="true" />
                  <span>Highlight</span>
                </button>
                <button
                  type="button"
                  className="story-delete-btn"
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete
                </button>
              </div>
            </div>
          )}

          {!isOwn && (
            <form
              className={`story-reply-bar${reactionBarOpen ? ' is-open' : ''}`}
              onSubmit={(e) => {
                e.preventDefault();
                handleSendReply();
              }}
            >
              {(() => {
                const visibleOutbox = replyOutboxList.filter(
                  (item) =>
                    String(item.storyId) === String(story.id) ||
                    String(item.recipientId) === String(activeGroup?.user?.id)
                );
                if (!visibleOutbox.length) return null;
                return (
                  <div className="story-reply-outbox" role="status" aria-live="polite">
                    {visibleOutbox.map((item) => (
                      <div
                        key={item.id}
                        className={`story-reply-outbox-item is-${item.status}`}
                      >
                        <span className="story-reply-outbox-label">
                          {item.status === 'failed'
                            ? `Failed: ${item.label}`
                            : item.status === 'pending'
                              ? `Pending: ${item.label}`
                              : `Sending ${item.label}…`}
                        </span>
                        {item.status === 'failed' && (
                          <div className="story-reply-outbox-actions">
                            <button
                              type="button"
                              className="story-reply-outbox-retry"
                              onClick={() => item.retry?.()}
                              aria-label={`Retry ${item.label}`}
                            >
                              <RotateCw size={12} aria-hidden="true" />
                              Retry
                            </button>
                            <button
                              type="button"
                              className="story-reply-outbox-dismiss"
                              onClick={() => {
                                removeOfflineMessage(currentUserId, item.id).catch(() => {});
                                removeReplyOutbox(item.id);
                              }}
                              aria-label={`Dismiss ${item.label}`}
                            >
                              <X size={12} aria-hidden="true" />
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                );
              })()}

              {replySentFlash ? (
                <p className="story-reply-sent" role="status" aria-live="polite">
                  {replySentFlash}
                </p>
              ) : null}

              <div className="story-quick-reactions" role="group" aria-label="Quick reactions">
                {QUICK_REACTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    className={`story-quick-react-btn${activeReaction === emoji ? ' active' : ''}`}
                    disabled={reacting || replyRecording}
                    aria-label={`React with ${emoji}`}
                    aria-pressed={activeReaction === emoji}
                    onClick={() => handleReact(emoji)}
                  >
                    {emoji}
                  </button>
                ))}
                {reactionBarOpen && (
                  <button
                    type="button"
                    className="story-quick-react-close"
                    aria-label="Close reactions"
                    onClick={() => setReactionBarOpen(false)}
                  >
                    <X size={15} strokeWidth={2.2} />
                  </button>
                )}
              </div>

              {story.allowReplies !== false && (
                <>
                  <input
                    ref={replyFileInputRef}
                    type="file"
                    accept="image/*,video/*,audio/*"
                    hidden
                    onChange={handleReplyFileChange}
                  />

              <div className="story-reply-row-main">
                <button
                  type="button"
                  className="story-icon-btn"
                  aria-label="Attach media"
                  disabled={sendingReply || replyRecording}
                  onClick={() => replyFileInputRef.current?.click()}
                >
                  <Paperclip size={18} strokeWidth={2} aria-hidden="true" />
                </button>

                <div className="story-reply-input-wrap">
                  <textarea
                    ref={replyInputRef}
                    rows={1}
                    value={replyText}
                    onFocus={() => setReplyFocused(true)}
                    onBlur={() => setReplyFocused(false)}
                    onChange={(e) => {
                      setReplyText(e.target.value);
                      autoGrow(e.target);
                    }}
                    onKeyDown={handleReplyKeyDown}
                    placeholder={
                      replyRecording
                        ? `Recording ${String(Math.floor(replyRecordSeconds / 60)).padStart(2, '0')}:${String(replyRecordSeconds % 60).padStart(2, '0')}…`
                        : 'Reply'
                    }
                    aria-label={`Reply to ${ownerDisplayName}`}
                    disabled={sendingReply || replyRecording}
                  />
                  <button
                    type="button"
                    className={`story-emoji-btn ${emojiPickerOpen ? 'open' : ''}`}
                    aria-label={emojiPickerOpen ? 'Close emoji picker' : 'Add emoji to reply'}
                    onClick={() => {
                      setEmojiPickerOpen((v) => !v);
                      setReactionPickerOpen(false);
                      setGifPickerOpen(false);
                    }}
                  >
                    {emojiPickerOpen ? <X size={17} strokeWidth={2.2} /> : <Smile size={17} strokeWidth={2} />}
                  </button>
                </div>

                {replyText.trim() ? (
                  <button
                    type="submit"
                    disabled={sendingReply}
                    aria-label="Send reply"
                    className="story-reply-send ready"
                  >
                    {sendingReply ? <span className="story-reply-spinner" /> : <Send size={16} strokeWidth={2.2} />}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`story-icon-btn ${replyRecording ? 'recording' : ''}`}
                    aria-label={replyRecording ? 'Stop recording' : 'Record a voice reply'}
                    disabled={sendingReply}
                    onClick={replyRecording ? stopReplyVoiceRecording : startReplyVoiceRecording}
                  >
                    {replyRecording ? <Square size={17} strokeWidth={2.2} /> : <Mic size={18} strokeWidth={2} />}
                  </button>
                )}

                <button
                  type="button"
                  className={`story-icon-btn ${stickerPickerOpen ? 'open' : ''}`}
                  aria-label={stickerPickerOpen ? 'Close sticker picker' : 'Send a sticker'}
                  disabled={sendingReply || replyRecording}
                  onClick={() => {
                    setStickerPickerOpen((v) => !v);
                    setEmojiPickerOpen(false);
                    setReactionPickerOpen(false);
                    setGifPickerOpen(false);
                  }}
                >
                  {stickerPickerOpen ? <X size={17} strokeWidth={2.2} /> : <Sticker size={18} strokeWidth={2} />}
                </button>

                <button
                  type="button"
                  className={`story-icon-btn story-gif-btn ${gifPickerOpen ? 'open' : ''}`}
                  aria-label={gifPickerOpen ? 'Close GIF picker' : 'Send a GIF'}
                  disabled={sendingReply || replyRecording}
                  onClick={() => {
                    setGifPickerOpen((v) => !v);
                    setEmojiPickerOpen(false);
                    setReactionPickerOpen(false);
                    setStickerPickerOpen(false);
                  }}
                >
                  {gifPickerOpen ? <X size={17} strokeWidth={2.2} /> : 'GIF'}
                </button>
              </div>

              {stickerPickerOpen && (
                <StickerPicker
                  disabled={sendingReply}
                  onSelect={handleSendStickerReply}
                  onClose={() => setStickerPickerOpen(false)}
                />
              )}

              {emojiPickerOpen && (
                <div className="story-emoji-picker anchored-left">
                  <div className="story-reaction-picker-header">
                    <input
                      type="text"
                      value={emojiQuery}
                      onChange={(e) => setEmojiQuery(e.target.value)}
                      placeholder="Search emoji"
                      autoFocus
                    />
                    <button
                      type="button"
                      className="story-reaction-picker-close"
                      aria-label="Close"
                      onClick={() => setEmojiPickerOpen(false)}
                    >
                      <X size={15} strokeWidth={2.2} />
                    </button>
                  </div>
                  <div className="story-reaction-picker-grid">
                    {emojiResults.map((emoji) => (
                      <button key={emoji} type="button" onClick={() => insertEmoji(emoji)}>
                        {emoji}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {reactionPickerOpen && (
                <div className="story-reaction-picker anchored-right">
                  <div className="story-reaction-picker-header">
                    <input
                      type="text"
                      value={reactionQuery}
                      onChange={(e) => setReactionQuery(e.target.value)}
                      placeholder="Search emoji"
                      autoFocus
                    />
                    <button
                      type="button"
                      className="story-reaction-picker-close"
                      aria-label="Close"
                      onClick={() => setReactionPickerOpen(false)}
                    >
                      <X size={15} strokeWidth={2.2} />
                    </button>
                  </div>
                  <div className="story-reaction-picker-grid">
                    {reactionResults.map((emoji) => (
                      <button key={emoji} type="button" onClick={() => handleReact(emoji)}>
                        {emoji}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {gifPickerOpen && (
                <div
                  className="story-reaction-picker anchored-right"
                  style={{ width: 'min(320px, calc(100vw - 32px))' }}
                >
                  <div className="story-reaction-picker-header">
                    <input
                      type="text"
                      value={gifQuery}
                      onChange={(e) => setGifQuery(e.target.value)}
                      placeholder="Search GIFs"
                      autoFocus
                    />
                    <button
                      type="button"
                      className="story-reaction-picker-close"
                      aria-label="Close"
                      onClick={() => setGifPickerOpen(false)}
                    >
                      <X size={15} strokeWidth={2.2} />
                    </button>
                  </div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(3, 1fr)',
                      gap: 6,
                      maxHeight: 220,
                      overflow: 'auto',
                    }}
                  >
                    {gifLoading && (
                      <p className="empty-hint" style={{ gridColumn: '1 / -1' }}>
                        Searching…
                      </p>
                    )}
                    {!gifLoading && gifResults.length === 0 && (
                      <p className="empty-hint" style={{ gridColumn: '1 / -1' }}>
                        No GIFs found
                      </p>
                    )}
                    {gifResults.map((gif) => (
                      <button
                        key={gif.id}
                        type="button"
                        style={{ padding: 0, border: 0, borderRadius: 8, overflow: 'hidden', cursor: 'pointer' }}
                        disabled={sendingReply}
                        onClick={async () => {
                          try {
                            const resp = await fetch(gif.url);
                            if (!resp.ok) throw new Error('Could not download GIF');
                            const blob = await resp.blob();
                            const file = new File([blob], `gif-${Date.now()}.gif`, {
                              type: blob.type || 'image/gif',
                            });
                            await sendStoryReplyMedia(file, { mediaKind: 'gif' });
                          } catch (err) {
                            onError?.(err.message || 'Failed to send GIF — try again');
                          }
                        }}
                      >
                        <img
                          src={gif.previewUrl}
                          alt="GIF reaction"
                          style={{ width: '100%', height: 70, objectFit: 'cover', display: 'block' }}
                        />
                      </button>
                    ))}
                  </div>
                </div>
              )}
                </>
              )}
            </form>
          )}
        </div>
      </div>

      {isOwn && viewersOpen && (
        <StoryViewersSheet
          viewerCount={viewerCount}
          viewers={viewers}
          viewersHidden={viewersHidden}
          viewersHiddenReason={viewersHiddenReason}
          onClose={() => setViewersOpen(false)}
        />
      )}

      {isOwn && saveHighlightOpen && (
        <LazyChunkErrorBoundary onClose={() => setSaveHighlightOpen(false)}>
          <Suspense fallback={<ModalLoadingFallback />}>
            <HighlightPickerSheet
              open={saveHighlightOpen}
              onClose={() => setSaveHighlightOpen(false)}
              onError={onError}
              mediaUrl={mediaUrl}
              mediaBlob={mediaBlob}
              story={story}
            />
          </Suspense>
        </LazyChunkErrorBoundary>
      )}

      {reportOpen && (
        <div className="story-viewers-sheet-overlay" onClick={() => !reportBusy && setReportOpen(false)} role="presentation">
          <div
            className="story-viewers-sheet story-report-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={`Report ${ownerDisplayName}'s status`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="story-viewers-sheet-header">
              <span>Report {ownerDisplayName}</span>
              <button
                type="button"
                onClick={() => !reportBusy && setReportOpen(false)}
                aria-label="Close report dialog"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="story-report-body">
              <div className="report-reason-list">
                {REPORT_REASONS.map((r) => (
                  <label key={r.value} className="report-reason-option">
                    <input
                      type="radio"
                      name="story-report-reason"
                      value={r.value}
                      checked={reportReason === r.value}
                      disabled={reportBusy}
                      onChange={() => setReportReason(r.value)}
                    />
                    <span>{r.label}</span>
                  </label>
                ))}
              </div>
              <textarea
                className="report-details-input"
                placeholder="Additional details (optional)"
                maxLength={500}
                value={reportDetails}
                disabled={reportBusy}
                onChange={(e) => setReportDetails(e.target.value)}
              />
              <div className="report-panel-actions">
                <button type="button" onClick={() => setReportOpen(false)} disabled={reportBusy}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={reportBusy}
                  onClick={handleSubmitReport}
                >
                  {reportBusy ? 'Submitting…' : 'Submit report'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="Delete this status?"
        message="This status will be removed for everyone who can see it. This can’t be undone."
        confirmLabel="Delete status"
        cancelLabel="Keep status"
        danger
        busy={deleting}
        onCancel={() => {
          if (!deleting) setConfirmDelete(false);
        }}
        onConfirm={confirmDeleteStory}
      />
    </div>,
    document.body
  );
});

export default StoryViewer;
