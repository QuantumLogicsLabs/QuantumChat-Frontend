import { useMemo, useState } from 'react';
import { Check, Search, Users, X } from 'lucide-react';
import UserAvatar from './UserAvatar.jsx';

export default function StoryShareModal({ conversations = [], story, busy, error, onClose, onSend }) {
  const [query, setQuery] = useState('');
  const [note, setNote] = useState('');
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return conversations.filter((conversation) => {
      if (conversation.isSelfChat) return false;
      if (conversation.type !== 'dm' && conversation.type !== 'group') return false;
      return !q || `${conversation.title || ''} ${conversation.searchText || ''}`.toLowerCase().includes(q);
    });
  }, [conversations, query]);
  const selected = conversations.filter((conversation) => selectedKeys.has(conversation.key));

  function toggle(conversation) {
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(conversation.key)) next.delete(conversation.key);
      else next.add(conversation.key);
      return next;
    });
  }

  async function submit() {
    const outcome = await onSend(selected, note);
    if (outcome?.failedKeys) setSelectedKeys(new Set(outcome.failedKeys));
  }

  return (
    <div className="confirm-overlay" role="dialog" aria-modal="true" aria-label="Share story">
      <div className="story-share-modal">
        <div className="forward-modal-header">
          <h2>Share story</h2>
          <button type="button" className="create-group-close" onClick={onClose} aria-label="Close" disabled={busy}>
            <X size={16} />
          </button>
        </div>
        <p className="forward-modal-copy">
          Share a reference to this {story?.mediaType === 'text' ? 'text status' : 'story'}. Recipients still need permission to view it.
        </p>
        {selected.length > 0 && (
          <div className="story-share-selected" aria-label={`${selected.length} recipients selected`}>
            {selected.map((conversation) => (
              <span className="story-share-chip" key={conversation.key}>{conversation.title}</span>
            ))}
          </div>
        )}
        <div className="forward-search">
          <Search size={16} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search friends and groups…"
            aria-label="Search friends and groups"
            disabled={busy}
          />
        </div>
        <div className="forward-list story-share-list">
          {filtered.length === 0 ? (
            <p className="empty-hint">No conversations found.</p>
          ) : filtered.map((conversation) => {
            const isSelected = selectedKeys.has(conversation.key);
            const peer = conversation.peer || {};
            return (
              <button
                key={conversation.key}
                type="button"
                className={`forward-list-item ${isSelected ? 'story-share-item-selected' : ''}`}
                disabled={busy}
                onClick={() => toggle(conversation)}
                aria-pressed={isSelected}
              >
                {conversation.type === 'group' ? (
                  <span className="story-share-group-avatar"><Users size={17} aria-hidden="true" /></span>
                ) : (
                  <UserAvatar
                    userId={peer.id || conversation.id}
                    name={conversation.title}
                    hasAvatar={Boolean(peer.hasAvatar || peer.avatarPath || peer.avatarUrl)}
                    size="sm"
                  />
                )}
                <span className="user-list-name">{conversation.title}</span>
                {conversation.type === 'group' && <span className="story-share-kind">Group</span>}
                <span className="story-share-check" aria-hidden="true">{isSelected ? <Check size={16} /> : null}</span>
              </button>
            );
          })}
        </div>
        <label className="story-share-note-label" htmlFor="story-share-note">Add a message (optional)</label>
        <textarea
          id="story-share-note"
          className="story-share-note"
          value={note}
          onChange={(event) => setNote(event.target.value.slice(0, 1000))}
          placeholder="Write a message…"
          maxLength={1000}
          disabled={busy}
        />
        {error && <p className="story-share-error" role="alert">{error}</p>}
        <div className="story-share-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button
            type="button"
            className="btn-primary"
            onClick={submit}
            disabled={busy || selected.length === 0}
          >
            {busy ? 'Sending…' : `Send${selected.length ? ` (${selected.length})` : ''}`}
          </button>
        </div>
      </div>
    </div>
  );
}
