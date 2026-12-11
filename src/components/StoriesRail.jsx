import { Camera, ChevronRight, FilePen, ImagePlus, Mic, Pencil, Radio, Type, X } from 'lucide-react';
import { forwardRef, lazy, Suspense, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import client from '../api/client.js';
import '../styles/liveStream.css';
import { useAuth } from '../context/AuthContext.jsx';
import { KEY_SET_SIZE, pickRandom, sealMessage } from '../crypto/keys.js';
import {
  findSecretKeyForPublicKey,
  getCurrentKeySet,
  getKeyringSyncStatus,
  getStoredUser,
} from '../crypto/keyStorage.js';
import { compressVideo } from '../crypto/videoCompressor.js';
import { useStatusStore } from '../hooks/useStatusStore.js';
import { getDisplayName } from '../utils/getDisplayName.js';
import { getOfflineMedia, removeOfflineMedia, saveOfflineMedia } from '../utils/offlineMediaQueue.js';
import LazyChunkErrorBoundary, { ModalLoadingFallback } from './LazyChunkErrorBoundary.jsx';
import StatusPrivacyModal from './StatusPrivacyModal.jsx';
import StatusRing from './StatusRing.jsx';
import StoryCaptionOverlay from './StoryCaptionOverlay.jsx';
import { StoryLocalPreview, StoryPublishControls, useStoryPublishOptions } from './StoryPublishControls.jsx';
import StoryViewer from './StoryViewer.jsx';
import UserAvatar from './UserAvatar.jsx';

const StoryHistoryPanel = lazy(() => import('./StoryHistoryPanel.jsx'));
const TextStoryComposer = lazy(() => import('./TextStoryComposer.jsx'));
const StoryMediaEditor = lazy(() => import('./StoryMediaEditor.jsx'));
const MAX_STORY_SECONDS = 60;
const MAX_STORY_UPLOAD_BYTES = 95 * 1024 * 1024; // stay under server 100MB limit
const COMPRESS_IF_LARGER_THAN = 4 * 1024 * 1024; // compress status videos over ~4MB
const FORCE_COMPRESS_IF_LARGER_THAN = 20 * 1024 * 1024; // don't skip re-encode above ~20MB
const TTL_PRESETS = [
  { label: '1 hour', ms: 60 * 60 * 1000 },
  { label: '6 hours', ms: 6 * 60 * 60 * 1000 },
  { label: '24 hours', ms: 24 * 60 * 60 * 1000 },
  { label: '3 days', ms: 3 * 24 * 60 * 60 * 1000 },
  { label: '7 days', ms: 7 * 24 * 60 * 60 * 1000 },
];
const DEFAULT_TTL_MS = TTL_PRESETS[2].ms; // 24h
const MIN_TTL_MS = 15 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function bytesToBase64(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function base64ToBytes(b64) {
  // Multipart form fields sometimes turn '+' into spaces; normalize before atob.
  const normalized = String(b64 || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/\s/g, '');
  const bin = atob(normalized);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function aesGcmEncryptBlob(file) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new Uint8Array(await file.arrayBuffer());

  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  return {
    cipherBytes: new Uint8Array(cipherBuf),
    keyB64: bytesToBase64(rawKey),
    ivB64: bytesToBase64(iv),
  };
}



function probeMediaDuration(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const isVideo = file.type.startsWith('video/');
    const el = document.createElement(isVideo ? 'video' : 'audio');
    el.preload = 'metadata';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      el.removeAttribute('src');
      el.load?.();
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error('Could not read this video — try another clip'));
    }, 12_000);
    el.onloadedmetadata = () => {
      const seconds = el.duration;
      if (!Number.isFinite(seconds) || seconds <= 0) {
        finish(reject, new Error('Could not read this video duration — try another clip'));
        return;
      }
      finish(resolve, Math.round(seconds * 1000));
    };
    el.onerror = () => {
      finish(reject, new Error('Could not read this video — try another clip'));
    };
    el.src = url;
  });
}



/**
 * Each envelope seals the media key for one viewer. The caption and its free
 * placement ride along inside it: the server drops plaintext captions on sealed
 * stories, so this is the only way they reach viewers without leaking.
 */
function buildStoryEnvelopes(audience, keyB64, ivB64, captionMeta = null) {
  const secret = { keyB64, ivB64 };
  const caption = typeof captionMeta?.caption === 'string' ? captionMeta.caption.trim().slice(0, 200) : '';
  if (caption) {
    secret.caption = caption;
    secret.captionMode = captionMeta.captionMode === 'free' ? 'free' : 'fixed';
    if (secret.captionMode === 'free' && captionMeta.captionStyle) {
      secret.captionStyle = captionMeta.captionStyle;
    }
  }
  const secretPayload = JSON.stringify(secret);
  return audience.map((u) => {
    const keys = (u.publicKeys || []).filter(Boolean);
    if (!keys.length) throw new Error(`Missing X5 keys for ${u.username || u.id}`);
    const sealed = sealMessage(secretPayload, pickRandom(keys));
    return { user: String(u.id), ...sealed };
  });
}


/**
 * Open the AES media key from any of this viewer's story envelopes.
 * Returns { ok: true, payload } on success, or { ok: false, reason, targetPublicKey? }
 * so the UI can show a precise message (no envelope vs. no matching secret vs. decrypt failure).
 */





const StoriesRail = forwardRef(function StoriesRail(
  {
    currentUser,
    users = [],
    onError,
    notifSettings,
    liveStreams = [],
    onGoLive,
    onWatchLive,
    statusStore: externalStatusStore = null,
    onUserUpdated,
    onReplySent,
    onShareStory,
  },
  ref
) {
  const { keyringInSync, keyringNeedsResync, refreshUserFromServer, verifyKeySync } = useAuth();
  const internalStatusStore = useStatusStore(
    externalStatusStore
      ? { currentUser: null }
      : { currentUser, users, notifSettings, onUserUpdated }
  );
  const statusStore = externalStatusStore || internalStatusStore;
  const {
    storiesLoading,
    draftCount,
    viewedIds,
    mutedUserIds,
    pendingReplies,
    ownGroup,
    recentGroups,
    viewedGroups,
    mutedGroups,
    loadStories,
    loadDraftsCount,
    markStoryViewed,
    toggleMuteUser,
    upsertPendingUpload,
    removePendingUpload,
    upsertPendingReply,
    removePendingReply,
    getFirstUnviewedIndex,
  } = statusStore;

  const [viewer, setViewer] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [uploadPhase, setUploadPhase] = useState(''); // '', 'compress', 'encrypt', 'upload'
  const [composerError, setComposerError] = useState('');
  const [pendingQueue, setPendingQueue] = useState([]); // File[]
  const [pendingIndex, setPendingIndex] = useState(0);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState(null);
  const [batchProgress, setBatchProgress] = useState(null); // { done, total } while posting
  const [unavailable, setUnavailable] = useState(false);
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [textComposerOpen, setTextComposerOpen] = useState(false);
  const [editingFile, setEditingFile] = useState(null);
  const [editingRemaining, setEditingRemaining] = useState([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState('drafts');
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [fabHost, setFabHost] = useState(null);

  const mediaInputRef = useRef(null);
  const audioInputRef = useRef(null);
  const storyFriends = useMemo(() => {
    const friendSet = new Set((currentUser?.friends || []).map(String));
    return (users || [])
      .filter((u) => u?.id && friendSet.has(String(u.id)))
      .map((u) => ({ id: String(u.id), username: u.username, hasAvatar: u.hasAvatar }));
  }, [users, currentUser?.friends]);

  useEffect(() => {
    // Handle shared story links: e.g. /chat?story=:storyId
    try {
      const params = new URLSearchParams(window.location.search);
      const sharedStoryId = params.get('story');
      if (sharedStoryId) {
        client.get(`/stories/${sharedStoryId}`).then(({ data }) => {
          const s = data.data;
          if (s) {
            const singleGroup = { user: s.user, items: [s] };
            setUnavailable(false);
            setViewer({ queue: [singleGroup], groupIndex: 0, index: 0 });
          }
        }).catch(() => {
          setUnavailable(true);
        });
      }
    } catch {
      // ignore URLSearchParams errors
    }
  }, []);

  useEffect(() => {
    setFabHost(document.querySelector('.qc-conversation-pane'));
  }, []);

  useEffect(() => {
    if (!createSheetOpen) return undefined;
    function onKey(e) {
      if (e.key === 'Escape') setCreateSheetOpen(false);
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [createSheetOpen]);

  function handleFileSelected(e) {
     const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    setCreateSheetOpen(false);
    setTextComposerOpen(false);
    setComposerError('');
    const first = files[0];
    const editable = first.type.startsWith('image/') || first.type.startsWith('video/') ||
      /\.(mp4|mov|webm|m4v|mkv)$/i.test(first.name || '');
    if (editable) {
      setEditingFile(first);
      setEditingRemaining(files.slice(1));
      return;
    }
    setPendingQueue(files);
    setPendingIndex(0);
    setPendingPreviewUrl(URL.createObjectURL(files[0]));
  }

  function openCreateSheet() {
    if (uploading) return;
    setCreateSheetOpen(true);
  }

  function openOwnStoriesOrCreate() {
    if (uploading) return;
    if (ownGroup?.items?.length) {
      setUnavailable(false);
      setViewer({
        queue: [ownGroup],
        groupIndex: 0,
        index: getFirstUnviewedIndex(ownGroup),
      });
      return;
    }
    openCreateSheet();
  }

  function openGroupViewer(group, section = 'all') {
    if (!group?.items?.length) return;
    setUnavailable(false);
    const activeQueue =
      section === 'muted'
        ? mutedGroups
        : [...recentGroups, ...viewedGroups];
    const gIdx = activeQueue.findIndex((g) => String(g.user?.id) === String(group.user?.id));
    const finalQueue = gIdx >= 0 ? activeQueue : [group];
    const finalGroupIndex = gIdx >= 0 ? gIdx : 0;
    setViewer({
      queue: finalQueue,
      groupIndex: finalGroupIndex,
      index: getFirstUnviewedIndex(finalQueue[finalGroupIndex]),
    });
  }


  function reportStoryError(message) {
    const text = String(message || 'Failed to upload story');
    setComposerError(text);
    onError?.(text);
  }

  async function uploadStory(file, ttlMs, allowReplies = true, options = {}) {
    const status = options.status || 'published';
    const clientStoryId = options.clientStoryId || crypto.randomUUID();
    const isPublished = status === 'published';

    try {
      setUploading(true);
      setUploadPhase('');
      setComposerError('');
      if (isPublished) {
        upsertPendingUpload?.({
          id: clientStoryId,
          label: file.name || 'status',
          mediaType: file.type?.startsWith('video/') ? 'video' : file.type?.startsWith('audio/') ? 'audio' : 'image',
          status: 'sending',
        });
      }
      if (!globalThis.crypto?.subtle) {
        throw new Error('This browser cannot securely encrypt stories. Use a supported browser or HTTPS.');
      }

      // Make sure our local keyring is actually in sync with the server before
      // sealing anything to it — this is the fix for stories being undecryptable.
      if (keyringNeedsResync || !keyringInSync) {
        await verifyKeySync().catch(() => refreshUserFromServer().catch(() => null));
      }
      const ownerUser = getStoredUser() || currentUser;
      const sync = getKeyringSyncStatus(ownerUser.id, ownerUser.publicKeys || []);
      if (sync.status !== 'synced') {
        if (isPublished) removePendingUpload?.(clientStoryId);
        reportStoryError(
          'Encryption keys are out of sync with the server. Use Settings → Regenerate & resync keys before posting stories.'
        );
        return false;
      }

      let fileToUpload = file;
      let durationMs = 0;
      const looksLikeAv =
        file.type.startsWith('video/') ||
        file.type.startsWith('audio/') ||
        /\.(mp4|mov|webm|m4v|mkv|mp3|m4a|wav|ogg)$/i.test(file.name || '');
      if (looksLikeAv) {
        try {
          durationMs = await probeMediaDuration(file);
        } catch (err) {
          if (isPublished) removePendingUpload?.(clientStoryId);
          reportStoryError(err?.message || 'Could not read this media file');
          return false;
        }
        if (durationMs > MAX_STORY_SECONDS * 1000) {
          if (isPublished) removePendingUpload?.(clientStoryId);
          reportStoryError(
            `This video is too long (${Math.ceil(durationMs / 1000)}s). Stories must be ${MAX_STORY_SECONDS} seconds or shorter.`
          );
          return false;
        }
      }

      // Large phone videos exceed the upload limit — compress before sealing.
      const isVideo =
        file.type.startsWith('video/') ||
        /\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name || '');
      if (isVideo && file.size > COMPRESS_IF_LARGER_THAN) {
        setUploadPhase('compress');
        try {
          fileToUpload = await compressVideo(
            file,
            undefined,
            undefined,
            { force: file.size > FORCE_COMPRESS_IF_LARGER_THAN }
          );
        } catch (err) {
          if (file.size > MAX_STORY_UPLOAD_BYTES) {
            if (isPublished) removePendingUpload?.(clientStoryId);
            reportStoryError(
              err?.message ||
                'Could not compress this video. Try a shorter clip under 60 seconds.'
            );
            return false;
          }
          // Compression failed but original still fits — continue with original.
          fileToUpload = file;
        }
      }

      if (fileToUpload.size > MAX_STORY_UPLOAD_BYTES) {
        if (isPublished) removePendingUpload?.(clientStoryId);
        reportStoryError(
          'This video is still too large after compression. Try a shorter clip (under 60 seconds).'
        );
        return false;
      }

      if (!options.skipOutbox) {
        await saveOfflineMedia(currentUser.id, {
          id: clientStoryId,
          type: 'story',
          conversationKey: `story:${currentUser.id}`,
          filename: fileToUpload.name || 'story.enc',
          mimetype: fileToUpload.type || 'application/octet-stream',
          sourceBytes: new Uint8Array(await fileToUpload.arrayBuffer()),
          storyOptions: { ttlMs, allowReplies, options: { ...options, clientStoryId, skipOutbox: true } },
        });
      }
      const form = new FormData();
      form.append('clientStoryId', clientStoryId);
      const canSeal = typeof crypto !== 'undefined' && crypto.subtle;

      if (canSeal) {
        setUploadPhase('encrypt');
        const sealed = await aesGcmEncryptBlob(fileToUpload);

        const ownerKeySet = getCurrentKeySet(ownerUser.id, KEY_SET_SIZE);
        const ownerPublicKeys = ownerKeySet.map((k) => k.publicKey).filter(Boolean);
        if (ownerPublicKeys.length !== KEY_SET_SIZE) {
          throw new Error('Your local keyring is incomplete — import keys.txt or regenerate keys');
        }
        for (const pk of ownerPublicKeys) {
          if (!findSecretKeyForPublicKey(ownerUser.id, pk)) {
            throw new Error('Local keyring is incomplete — re-import your keys.txt');
          }
        }

        const audienceMap = new Map();
        audienceMap.set(String(ownerUser.id), {
          id: String(ownerUser.id),
          username: ownerUser.username,
          publicKeys: ownerPublicKeys,
        });
        let audienceCursor = null;
        let hasMoreAudience = true;
        while (hasMoreAudience) {
          const { data } = await client.get('/stories/audience-keys', {
            params: {
              limit: 100,
              ...(audienceCursor ? { cursor: audienceCursor } : {}),
              ...(options.audienceMode ? { audienceMode: options.audienceMode } : {}),
              ...(Array.isArray(options.audienceUsers) && options.audienceUsers.length
                ? { audienceUsers: options.audienceUsers.join(',') }
                : {}),
            },
          });
          for (const recipient of data.data || []) {
            if (!recipient.publicKeys?.length) {
              throw new Error(
                `Cannot encrypt this story for ${recipient.username || recipient.id}: their encryption keys are missing`
              );
            }
            audienceMap.set(String(recipient.id), recipient);
          }
          hasMoreAudience = Boolean(data.meta?.hasMore);
          audienceCursor = data.meta?.nextCursor || null;
          if (hasMoreAudience && !audienceCursor) {
            throw new Error('Could not load the complete story audience');
          }
        }
        const audience = [...audienceMap.values()];
        if (!audience[0].publicKeys?.length) {
          throw new Error('Your account is missing X5 public keys');
        }

        const serverKeys = new Set((ownerUser.publicKeys || []).map((k) => k.toLowerCase()));
        const localKeys = new Set(ownerPublicKeys.map((k) => k.toLowerCase()));
        const keysMatchServer = ownerPublicKeys.every((k) => serverKeys.has(k.toLowerCase()));
        if (!keysMatchServer || serverKeys.size !== localKeys.size) {
          throw new Error(
            'Local encryption keys do not match the server — regenerate & resync keys before posting stories'
          );
        }

        const envelopes = buildStoryEnvelopes(audience, sealed.keyB64, sealed.ivB64, {
          caption: options.caption,
          captionMode: options.captionMode,
          captionStyle: options.captionStyle,
        });

        form.append(
          'file',
          new Blob([sealed.cipherBytes], { type: 'application/octet-stream' }),
          'story.enc'
        );
        form.append('sealed', 'true');
        const mime =
          fileToUpload.type ||
          (isVideo ? 'video/mp4' : file.type.startsWith('audio/') ? 'audio/webm' : 'application/octet-stream');
        form.append('mimetype', mime);
        if (mime.startsWith('image/')) form.append('mediaType', 'image');
        else if (mime.startsWith('video/') || isVideo) form.append('mediaType', 'video');
        else if (mime.startsWith('audio/')) form.append('mediaType', 'audio');
        form.append('contentIv', sealed.ivB64);
        form.append('envelopes', JSON.stringify(envelopes));
      }
      form.append('durationMs', String(durationMs));
      form.append('ttlMs', String(ttlMs));
      form.append('allowReplies', String(allowReplies));
      form.append('viewOnce', String(Boolean(options.viewOnce)));
      form.append('caption', options.caption || '');
      form.append('captionMode', options.captionMode || 'fixed');
      if (Array.isArray(options.mentions) && options.mentions.length) {
        form.append('mentions', JSON.stringify(options.mentions));
      }
      if (options.captionMode === 'free' && options.captionStyle) {
        form.append('captionStyle', JSON.stringify(options.captionStyle));
      }
      form.append('status', status);
      if (options.audienceMode) {
        form.append('audienceMode', options.audienceMode);
        form.append('audienceUsers', JSON.stringify(options.audienceUsers || []));
      }
      if (status === 'scheduled' && options.publishAt) {
        form.append('publishAt', options.publishAt);
      }

      setUploadPhase('upload');
      await client.post('/stories', form, { timeout: 5 * 60 * 1000 });
      if (options.audienceMode && currentUser) {
        onUserUpdated?.({
          ...currentUser,
          lastStoryAudience: {
            mode: options.audienceMode,
            users: options.audienceUsers || [],
          },
        });
      }
      await removeOfflineMedia(currentUser.id, clientStoryId);
      removePendingUpload?.(clientStoryId);
      if (status === 'published') await loadStories();
      await loadDraftsCount();
      return true;
    } catch (err) {
      const msg = err.response?.data?.error || err.message || 'Failed to upload story';
      if (isPublished) {
        upsertPendingUpload?.({
          id: clientStoryId,
          label: file.name || 'status',
          status: 'failed',
          error: msg,
          retry: () => uploadStory(file, ttlMs, allowReplies, { ...options, clientStoryId }),
        });
      }
      reportStoryError(msg);
      return false;
    } finally {
      setUploading(false);
      setUploadPhase('');
    }
  }
  const offlineRetryRef = useRef({ inFlight: false, failCounts: new Map() });

  useEffect(() => {
    async function retryStories() {
      if (!navigator.onLine || !currentUser?.id) return;
      // Never let two retry passes overlap — that's what turns one stuck
      // item into a growing pile of concurrent duplicate requests.
      if (offlineRetryRef.current.inFlight) return;
      offlineRetryRef.current.inFlight = true;
      try {
        const pending = (await getOfflineMedia(currentUser.id)).filter((entry) => entry.type === 'story');
        for (const entry of pending) {
          const fails = offlineRetryRef.current.failCounts.get(entry.id) || 0;
          if (fails >= 3) continue; // stop hammering a permanently broken item
          const file = new File([entry.sourceBytes], entry.filename || 'story.enc', { type: entry.mimetype || 'application/octet-stream' });
          const ok = await uploadStory(file, entry.storyOptions?.ttlMs, entry.storyOptions?.allowReplies, entry.storyOptions?.options || {});
          if (!ok) {
            offlineRetryRef.current.failCounts.set(entry.id, fails + 1);
          } else {
            offlineRetryRef.current.failCounts.delete(entry.id);
          }
        }
      } finally {
        offlineRetryRef.current.inFlight = false;
      }
    }
    const retry = () => retryStories().catch(() => {});
    window.addEventListener('online', retry);
    retry();
    return () => window.removeEventListener('online', retry);
  }, [currentUser?.id]);

  function closeComposer() {
    if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    setPendingQueue([]);
    setPendingIndex(0);
     setPendingPreviewUrl(null);
     setEditingFile(null);
     setEditingRemaining([]);
     setTextComposerOpen(false);
     setComposerError('');
    setBatchProgress(null);

  }

  async function confirmPostStory(ttlMs, allowReplies, options = {}) {
     if (!pendingQueue.length || uploading) return;
    const total = pendingQueue.length;
    setBatchProgress({ done: 0, total });

    for (let i = 0; i < total; i += 1) {
     const file = pendingQueue[i];
      setPendingIndex(i);
      if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
      setPendingPreviewUrl(URL.createObjectURL(file));

      // Scheduled batches: stagger publishAt by a few seconds each so they
      // don't all collide on the same instant and reorder unpredictably.
      const itemOptions =
        options.status === 'scheduled' && options.publishAt
          ? { ...options, publishAt: new Date(new Date(options.publishAt).getTime() + i * 5000).toISOString() }
          : options;

      // eslint-disable-next-line no-await-in-loop
      const ok = await uploadStory(file, ttlMs, allowReplies, itemOptions);
      if (!ok) {
        // uploadStory already reported the error via reportStoryError.
        setBatchProgress(null);
        return;
      }
      setBatchProgress({ done: i + 1, total });
    }

    closeComposer();
   }
  async function confirmPostTextStory(file, ttlMs, allowReplies, options = {}) {
    if (!file || uploading) return;
    const ok = await uploadStory(file, ttlMs, allowReplies, options);
    if (ok) closeComposer();
  }

  async function openDraftPreview(draft) {
    setHistoryOpen(false);
    try {
      setUnavailable(false);
      const draftGroup = {
        user: draft.user || {
          id: currentUser?.id,
          username: currentUser?.username,
          hasAvatar: currentUser?.hasAvatar,
        },
        items: [draft],
      };
      setViewer({ queue: [draftGroup], groupIndex: 0, index: 0 });
    } catch {
      onError?.('Could not open draft preview');
    }
  }
  function openActiveStoryPreview(items, index) {
    setUnavailable(false);
    const activeOwnGroup = { user: currentUser, items };
    setViewer({ queue: [activeOwnGroup], groupIndex: 0, index });
  }
  const liveRings = useMemo(() => liveStreams.filter((s) => !s.isHost), [liveStreams]);
  const liveHostIds = useMemo(() => new Set(liveRings.map((s) => String(s.host?.id))), [liveRings]);

  useImperativeHandle(ref, () => ({
    async openStoryById(storyId) {
      try {
        const { data } = await client.get(`/stories/${storyId}`);
        const story = data.data;
        if (!story) {
          setUnavailable(true);
          return;
        }
        setUnavailable(false);
        const singleGroup = { user: story.user, items: [story] };
        setViewer({ queue: [singleGroup], groupIndex: 0, index: 0 });
      } catch {
        setUnavailable(true);
      }
    },
    openOwnStories: openOwnStoriesOrCreate,
    openCreateSheet,
    openGroup: openGroupViewer,
    openHistory: (tab = 'active') => {
      setHistoryTab(tab);
      setHistoryOpen(true);
    },
    openPrivacy: () => setPrivacyOpen(true),
    closeViewer: () => setViewer(null),
    refreshStories: loadStories,
  }));

  const railContacts = useMemo(
    () =>
      [...recentGroups, ...viewedGroups].filter(
        (g) => !liveHostIds.has(String(g.user?.id))
      ),
    [recentGroups, viewedGroups, liveHostIds]
  );

  return (
    <div className="stories-rail">

      <div className="story-add-wrap">
        <button
          type="button"
          className={`story-ring add${uploading ? ' uploading' : ''}${ownGroup?.items?.length ? ' has-own' : ''}`}
          onClick={openOwnStoriesOrCreate}
          disabled={uploading}
          aria-label={ownGroup?.items?.length ? 'View your status' : 'Add status'}
        >
          <StatusRing
            userId={currentUser?.id}
            name={currentUser?.displayName || currentUser?.username}
            hasAvatar={Boolean(currentUser?.hasAvatar)}
            avatarSize="story"
            items={ownGroup?.items || []}
            viewedIds={viewedIds}
          />
          <span className="story-ring-label">
            {uploading
              ? uploadPhase === 'compress'
                ? 'Compressing…'
                : uploadPhase === 'encrypt'
                  ? 'Encrypting…'
                  : 'Uploading…'
              : 'My status'}
          </span>
        </button>
        <button
          type="button"
          className="story-add-badge"
          disabled={uploading}
          aria-label="Add status"
          onClick={openCreateSheet}
        >
          {uploading ? '…' : '+'}
        </button>
      </div>

      <input
        ref={mediaInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        hidden
        onChange={handleFileSelected}
      />
      <input
        ref={audioInputRef}
        type="file"
        accept="audio/*"
        multiple
        hidden
        onChange={handleFileSelected}
      />

      {storiesLoading &&
        [1, 2, 3].map((i) => (
          <div key={i} className="story-ring story-ring-skeleton" aria-hidden="true">
            <div className="skeleton skeleton-avatar story-skeleton-avatar" />
            <span className="skeleton skeleton-line story-skeleton-label" />
          </div>
        ))}

      {liveRings.map((s) => {
        const name = s.host?.displayName || s.host?.username || 'Friend';
        return (
          <button
            key={`live-${s.id}`}
            type="button"
            className="story-ring live"
            onClick={() => onWatchLive?.(s.id)}
            title={s.title ? `${name}: ${s.title}` : `${name} is live`}
            aria-label={`Watch ${name}'s live video${s.title ? `: ${s.title}` : ''}`}
          >
            <UserAvatar userId={s.host?.id} name={name} hasAvatar={s.host?.hasAvatar} size="story" />
            <span className="live-badge story-ring-live-badge">LIVE</span>
            <span className="story-ring-label">{name}</span>
          </button>
        );
      })}

      {!storiesLoading &&
        railContacts.map((g) => {
          const hasSealed = g.items.some((s) => s.sealed);
          const displayName = getDisplayName(g.user) || g.user?.username || 'Contact';
          return (
            <button
              key={String(g.user?.id)}
              type="button"
              className={`story-ring${hasSealed ? ' sealed' : ''}`}
              aria-label={`View ${displayName}'s status`}
              onClick={() => openGroupViewer(g, 'all')}
            >
              <StatusRing
                userId={g.user?.id}
                name={displayName}
                hasAvatar={Boolean(g.user?.hasAvatar)}
                avatarSize="story"
                items={g.items}
                viewedIds={viewedIds}
              />
              {hasSealed ? <span className="story-ring-sealed-dot" title="Sealed status" aria-label="Sealed" /> : null}
              <span className="story-ring-label">{displayName}</span>
            </button>
          );
        })}

      {viewer && (
        <StoryViewer
          queue={viewer.queue}
          group={viewer.group}
          startGroupIndex={viewer.groupIndex || 0}
          startIndex={viewer.index || 0}
          currentUserId={currentUser?.id}
          users={users}
          mutedUserIds={mutedUserIds}
          onToggleMute={toggleMuteUser}
          onMarkViewed={markStoryViewed}
          getFirstUnviewedIndex={getFirstUnviewedIndex}
          onError={onError}
          onClose={() => setViewer(null)}
          pendingReplies={pendingReplies}
          onUpsertReplyOutbox={upsertPendingReply}
          onRemoveReplyOutbox={removePendingReply}
          onReplySent={onReplySent}
          onShareStory={onShareStory}
          onReshareStory={(file) => {
            setViewer(null);
            if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
            setPendingQueue([file]);
            setPendingIndex(0);
            setPendingPreviewUrl(URL.createObjectURL(file));
          }}
          onDeleted={async ({ keepOpen } = {}) => {
            if (!keepOpen) setViewer(null);
            await loadStories({ quiet: Boolean(keepOpen) });
          }}
        />
      )}

      <StatusPrivacyModal
        open={privacyOpen}
        user={currentUser}
        onClose={() => setPrivacyOpen(false)}
        onUserUpdated={onUserUpdated}
      />
      {unavailable && (
        <div className="story-viewer-overlay" onClick={() => setUnavailable(false)}>
          <div className="story-unavailable-card" onClick={(e) => e.stopPropagation()}>
            <p className="story-unavailable-title">Story unavailable</p>
            <p>This story expired or was deleted.</p>
            <button type="button" onClick={() => setUnavailable(false)}>
              OK
            </button>
          </div>
        </div>
      )}
      {editingFile && (
        <LazyChunkErrorBoundary onClose={() => {
          setEditingFile(null);
          setEditingRemaining([]);
        }}>
          <Suspense fallback={<ModalLoadingFallback />}>
            <StoryMediaEditor
              file={editingFile}
              onCancel={() => {
                setEditingFile(null);
                setEditingRemaining([]);
              }}
              onError={reportStoryError}
              onDone={async (editedFile) => {
                const queue = [editedFile, ...editingRemaining];
                setEditingFile(null);
                setEditingRemaining([]);
                setPendingQueue(queue);
                setPendingIndex(0);
                setPendingPreviewUrl(URL.createObjectURL(editedFile));
              }}
            />
          </Suspense>
        </LazyChunkErrorBoundary>
      )}
     {pendingQueue.length > 0 && (
        <StoryComposer
         file={pendingQueue[pendingIndex]}
          previewUrl={pendingPreviewUrl}
          friends={storyFriends}
          initialAudience={currentUser?.lastStoryAudience}
          onCancel={closeComposer}
          onConfirm={confirmPostStory}
          uploading={uploading}
          uploadPhase={uploadPhase}
                    batchProgress={batchProgress}
         queueLength={pendingQueue.length}
          error={composerError}
          onError={reportStoryError}
        />
      )}
            {textComposerOpen && !pendingQueue.length && (
        <LazyChunkErrorBoundary onClose={() => setTextComposerOpen(false)}>
          <Suspense fallback={<ModalLoadingFallback />}>
            <TextStoryComposer
              friends={storyFriends}
              initialAudience={currentUser?.lastStoryAudience}
              onCancel={() => setTextComposerOpen(false)}
              onConfirm={confirmPostTextStory}
              uploading={uploading}
              onError={onError}
            />
          </Suspense>
        </LazyChunkErrorBoundary>
      )}

      {historyOpen && (
        <LazyChunkErrorBoundary onClose={() => setHistoryOpen(false)}>
          <Suspense fallback={<ModalLoadingFallback />}>
            <StoryHistoryPanel
              open={historyOpen}
              onClose={() => setHistoryOpen(false)}
              currentUserId={currentUser?.id}
              initialTab={historyTab}
              onError={onError}
              onChanged={() => {
                loadStories();
                loadDraftsCount();
              }}
              onPreviewDraft={openDraftPreview}
              onPreviewStory={openActiveStoryPreview}
            />
          </Suspense>
        </LazyChunkErrorBoundary>
      )}

      {createSheetOpen &&
        createPortal(
          <div
            className="status-create-overlay"
            onClick={() => setCreateSheetOpen(false)}
            role="presentation"
          >
            <div
              className="status-create-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="Add status"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="status-create-handle" aria-hidden />

              <div className="status-create-header">
                <div className="status-create-heading-wrap">
                  <h2 className="status-create-title">Add status</h2>
                  <p className="status-create-subtitle">Share a photo, video, voice note, text, or go live</p>
                </div>
                <button
                  type="button"
                  className="status-create-close"
                  onClick={() => setCreateSheetOpen(false)}
                  aria-label="Close"
                >
                  <X size={18} aria-hidden />
                </button>
              </div>

              <div className="status-create-options">
                <button
                  type="button"
                  className="status-create-option media-opt"
                  onClick={() => {
                    setCreateSheetOpen(false);
                    mediaInputRef.current?.click();
                  }}
                >
                  <span className="status-create-icon media">
                    <ImagePlus size={22} aria-hidden />
                  </span>
                  <span className="status-create-copy">
                    <strong>Photo &amp; video</strong>
                    <small>Upload from your gallery</small>
                  </span>
                  <span className="status-create-arrow">
                    <ChevronRight size={16} aria-hidden />
                  </span>
                </button>
                {typeof onGoLive === 'function' ? (
                  <button
                    type="button"
                    className="status-create-option live-opt"
                    onClick={() => {
                      setCreateSheetOpen(false);
                      onGoLive();
                    }}
                  >
                    <span className="status-create-icon live">
                      <Radio size={22} aria-hidden />
                    </span>
                    <span className="status-create-copy">
                      <strong>Go live</strong>
                      <small>Broadcast live video to friends or a group</small>
                    </span>
                    <span className="status-create-arrow">
                      <ChevronRight size={16} aria-hidden />
                    </span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="status-create-option audio-opt"
                  onClick={() => {
                    setCreateSheetOpen(false);
                    audioInputRef.current?.click();
                  }}
                >
                  <span className="status-create-icon audio">
                    <Mic size={22} aria-hidden />
                  </span>
                  <span className="status-create-copy">
                    <strong>Voice note</strong>
                    <small>Share an audio status</small>
                  </span>
                  <span className="status-create-arrow">
                    <ChevronRight size={16} aria-hidden />
                  </span>
                </button>
                <button
                  type="button"
                  className="status-create-option text-opt"
                  onClick={() => {
                    setCreateSheetOpen(false);
                    setTextComposerOpen(true);
                  }}
                >
                  <span className="status-create-icon text">
                    <Type size={22} aria-hidden />
                  </span>
                  <span className="status-create-copy">
                    <strong>Text status</strong>
                    <small>Type with colors and fonts</small>
                  </span>
                  <span className="status-create-arrow">
                    <ChevronRight size={16} aria-hidden />
                  </span>
                </button>
                <button
                  type="button"
                  className="status-create-option drafts-opt"
                  onClick={() => {
                    setCreateSheetOpen(false);
                    setHistoryTab('active');
                    setHistoryOpen(true);
                  }}
                >
                  <span className="status-create-icon drafts">
                    <FilePen size={22} aria-hidden />
                  </span>
                  <span className="status-create-copy">
                    <span className="status-create-title-row">
                      <strong>Story history</strong>
                      {draftCount > 0 && (
                        <span className="status-badge-count">{draftCount} waiting</span>
                      )}
                    </span>
                    <small>
                      {draftCount > 0
                        ? 'Preview, edit, or publish scheduled'
                        : 'Active, archived, and drafts'}
                    </small>
                  </span>
                  <span className="status-create-arrow">
                    <ChevronRight size={16} aria-hidden />
                  </span>
                </button>
              </div>
              <button
                type="button"
                className="status-create-cancel"
                onClick={() => setCreateSheetOpen(false)}
              >
                Cancel
              </button>
            </div>
          </div>,
          document.body
        )}

      {!uploading &&
        !pendingQueue.length &&
        !textComposerOpen &&
        !createSheetOpen &&
        !viewer &&
        fabHost &&
        createPortal(
          <div className="status-fabs" aria-label="Create status">
            <button
              type="button"
              className="status-fab text"
              title="Text status"
              aria-label="Text status"
              onClick={() => setTextComposerOpen(true)}
            >
              <Pencil size={20} aria-hidden />
            </button>
            <button
              type="button"
              className="status-fab camera"
              title="Add status"
              aria-label="Add photo, video, or other status"
              onClick={openCreateSheet}
            >
              <Camera size={24} aria-hidden />
            </button>
          </div>,
          fabHost
        )}
    </div>
  );
});

export default StoriesRail;

function StoryComposer({
  file,
  previewUrl,
  friends = [],
  initialAudience = null,
  onCancel,
  onConfirm,
  uploading,
  uploadPhase,
  batchProgress,
  queueLength = 1,
  error,
  onError,
}) {
  const opts = useStoryPublishOptions(DEFAULT_TTL_MS, initialAudience);
  const [showPreview, setShowPreview] = useState(false);
  const [localError, setLocalError] = useState('');
  const imagePreviewRef = useRef(null);
  const videoPreviewRef = useRef(null);
  const audioPreviewRef = useRef(null);

  const busyPostLabel =
    uploadPhase === 'compress'
      ? 'Compressing video…'
      : uploadPhase === 'upload'
        ? 'Uploading…'
        : 'Encrypting & posting…';

  const displayError = error || localError;

  useEffect(() => {
    setLocalError('');
  }, [file]);

  useEffect(() => {
    let safePreviewUrl = '';
    try {
      const parsed = new URL(previewUrl);
      if (parsed.protocol === 'blob:') safePreviewUrl = parsed.href;
    } catch {
      // Leave media sources unset for malformed preview URLs.
    }

    const previewElements = [
      imagePreviewRef.current,
      videoPreviewRef.current,
      audioPreviewRef.current,
    ].filter(Boolean);

    for (const element of previewElements) {
      if (safePreviewUrl) element.src = safePreviewUrl;
      else element.removeAttribute('src');
    }

    return () => {
      for (const element of previewElements) element.removeAttribute('src');
    };
  }, [previewUrl]);

  function reportError(message) {
    const text = String(message || 'Could not post story');
    setLocalError(text);
    onError?.(text);
  }

  async function submit(status) {
    if (uploading) return;
    setLocalError('');
    try {
      const options = opts.buildOptions(status);
      await onConfirm?.(opts.computeTtlMs(), opts.allowReplies, options);
    } catch (err) {
      reportError(err?.message || 'Could not save story');
    }
  }

  const isVideoFile =
    file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name || '');

  return createPortal(
    <div className="story-composer-overlay" onClick={uploading ? undefined : onCancel}>
      <div className="story-composer" onClick={(e) => e.stopPropagation()}>
        <div className="story-composer-top">
           <span>
            {queueLength > 1
              ? batchProgress
                ? `Posting ${batchProgress.done + 1} of ${batchProgress.total}…`
                : `New story (${queueLength} selected)`
              : 'New story'}
          </span>
          <button type="button" onClick={onCancel} aria-label="Cancel" disabled={uploading}>
            ×
          </button>
        </div>

        <div className="story-composer-preview" style={{ position: 'relative' }}>
          {file.type.startsWith('image/') && <img ref={imagePreviewRef} alt="" />}
          {isVideoFile && <video ref={videoPreviewRef} controls playsInline />}
          {file.type.startsWith('audio/') && <audio ref={audioPreviewRef} controls />}
          {opts.captionMode === 'free' && (
            <StoryCaptionOverlay
              caption={opts.caption}
              onCaptionChange={opts.setCaption}
              style={opts.captionStyle}
              onStyleChange={opts.setCaptionStyle}
            />
          )}
        </div>

        {displayError ? <p className="story-composer-error" role="alert">{displayError}</p> : null}

        <StoryPublishControls
          opts={opts}
          friends={friends}
          busy={uploading}
          canSubmit={!uploading}
          busyLabel={busyPostLabel}
          onPreview={() => setShowPreview(true)}
          onDraft={() => submit('draft')}
          onSchedule={() => submit('scheduled')}
          onPost={() => submit('published')}
        />

        <div className="story-composer-actions" style={{ paddingTop: 0 }}>
          <button type="button" className="story-composer-cancel" onClick={onCancel} disabled={uploading}>
            Cancel
          </button>
        </div>
      </div>
      {showPreview && (
        <StoryLocalPreview file={file} previewUrl={previewUrl} onClose={() => setShowPreview(false)} />
      )}
    </div>,
    document.body
  );
}