import {
  Check,
  CheckSquare,
  Clock,
  History,
  Layers,
  Lightbulb,
  Loader2,
  LogOut,
  Plus,
  Search,
  Sparkles,
  Tag,
  Undo2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type RefObject } from "react";
import type { SnapshotSummary } from "../api";
import { MEDIA_ACCEPT } from "../media";

export interface ThemeCount {
  theme: string;
  count: number;
}

interface TopBarProps {
  captureInputRef: RefObject<HTMLInputElement | null>;
  capturing: boolean;
  onCapture: (text: string) => void;
  addingNote: boolean;
  onAddNote: () => void;
  tidying: boolean;
  onTidy: () => void;
  organizing: boolean;
  onOrganize: () => void;
  themes: ThemeCount[];
  activeTheme: string | null;
  onSelectTheme: (theme: string | null) => void;
  tweakOpen: boolean;
  tweakSubmitting: boolean;
  onToggleTweak: () => void;
  onTweak: (instruction: string) => void;
  proposalCount: number;
  proposalPulse: boolean;
  onOpenProposals: () => void;
  listOpen: boolean;
  onToggleList: () => void;
  insightsOpen: boolean;
  onToggleInsights: () => void;
  insightCount: number;
  suggestedInsightCount: number;
  pendingSuggestionCount: number;
  checklistOpen: boolean;
  onToggleChecklist: () => void;
  todoCount: number;
  uploading: boolean;
  onUploadFile: (file: File) => void;
  snapshots: SnapshotSummary[];
  onUndo: () => void;
  onRestoreSnapshot: (id: string) => void;
  timelineOpen: boolean;
  onToggleTimeline: () => void;
  authRequired: boolean;
  onLogout: () => void;
}

function formatRelative(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(then).toLocaleDateString();
}

export function TopBar({
  captureInputRef,
  capturing,
  onCapture,
  addingNote,
  onAddNote,
  tidying,
  onTidy,
  organizing,
  onOrganize,
  themes,
  activeTheme,
  onSelectTheme,
  tweakOpen,
  tweakSubmitting,
  onToggleTweak,
  onTweak,
  proposalCount,
  proposalPulse,
  onOpenProposals,
  listOpen,
  onToggleList,
  insightsOpen,
  onToggleInsights,
  insightCount,
  suggestedInsightCount,
  pendingSuggestionCount,
  checklistOpen,
  onToggleChecklist,
  todoCount,
  uploading,
  onUploadFile,
  snapshots,
  onUndo,
  onRestoreSnapshot,
  timelineOpen,
  onToggleTimeline,
  authRequired,
  onLogout,
}: TopBarProps) {
  const [draft, setDraft] = useState("");
  const [tweakDraft, setTweakDraft] = useState("");
  const [themesOpen, setThemesOpen] = useState(false);
  const [themeQuery, setThemeQuery] = useState("");
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const themesMenuRef = useRef<HTMLDivElement | null>(null);
  const sortedThemes = [...themes].sort(
    (first, second) => second.count - first.count || first.theme.localeCompare(second.theme),
  );
  const normalizedThemeQuery = themeQuery.trim().toLowerCase();
  const visibleThemes =
    normalizedThemeQuery.length === 0
      ? sortedThemes
      : sortedThemes.filter((entry) => entry.theme.toLowerCase().includes(normalizedThemeQuery));
  const activeThemeCount = themes.find((entry) => entry.theme === activeTheme)?.count ?? 0;
  const actionableInsightCount = suggestedInsightCount + pendingSuggestionCount;
  const insightBadgeCount = actionableInsightCount > 0 ? actionableInsightCount : insightCount;
  const countParts: string[] = [];
  if (suggestedInsightCount > 0) {
    countParts.push(`${suggestedInsightCount} suggested insight${suggestedInsightCount === 1 ? "" : "s"}`);
  }
  if (pendingSuggestionCount > 0) {
    countParts.push(`${pendingSuggestionCount} pending suggestion${pendingSuggestionCount === 1 ? "" : "s"}`);
  }
  if (countParts.length === 0 && insightCount > 0) countParts.push(`${insightCount}`);
  const insightBadgeLabel = countParts.length > 0 ? ` (${countParts.join(", ")})` : "";

  useEffect(() => {
    if (!themesOpen) return;

    function handlePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (themesMenuRef.current && !themesMenuRef.current.contains(target)) {
        setThemesOpen(false);
        setThemeQuery("");
      }
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setThemesOpen(false);
      setThemeQuery("");
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [themesOpen]);

  function selectTheme(theme: string | null): void {
    onSelectTheme(theme);
    setThemesOpen(false);
    setThemeQuery("");
  }

  function toggleThemes(): void {
    if (themesOpen) setThemeQuery("");
    setThemesOpen(!themesOpen);
  }

  function handleUploadInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) onUploadFile(file);
  }

  function submitCapture(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const text = draft.trim();
    if (text.length === 0 || capturing) return;
    onCapture(text);
    setDraft("");
  }

  function submitTweak(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const instruction = tweakDraft.trim();
    if (instruction.length === 0 || tweakSubmitting) return;
    onTweak(instruction);
    setTweakDraft("");
  }

  return (
    <header className="topbar">
      <div className="topbar-brand">
        <img className="brand-logo" src="/icon.svg" alt="" width={24} height={24} aria-hidden />
        <span className="brand-name">mind</span>
      </div>

      <form className="capture-form" onSubmit={submitCapture}>
        <input
          ref={captureInputRef}
          className="capture-input"
          type="text"
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Type a thought or paste a URL... (Enter)"
          aria-label="Quick capture"
        />
        <kbd className="capture-hotkey">/</kbd>
        {capturing ? (
          <span className="capture-spinner" role="status" aria-label="Placing thought">
            <Loader2 size={16} className="spin" aria-hidden />
          </span>
        ) : null}
      </form>

      <nav className="topbar-actions" aria-label="Board actions">
        <button
          type="button"
          className={`action-button${checklistOpen ? " is-active" : ""}`}
          onClick={onToggleChecklist}
          aria-expanded={checklistOpen}
          aria-label={`Tasks${todoCount > 0 ? ` (${todoCount} open)` : ""}`}
          title="Daily checklist"
        >
          <CheckSquare size={15} aria-hidden />
          <span>Tasks</span>
          {todoCount > 0 ? <span className="task-badge">{todoCount}</span> : null}
        </button>

        <button
          type="button"
          className={`action-button${listOpen ? " is-active" : ""}`}
          onClick={onToggleList}
          aria-expanded={listOpen}
          title="Search ideas and sources (Ctrl+K)"
        >
          <Search size={15} aria-hidden />
          <span>List</span>
        </button>

        <button
          type="button"
          className={`action-button${insightsOpen ? " is-active" : ""}`}
          onClick={onToggleInsights}
          aria-expanded={insightsOpen}
          aria-label={`Insights & Suggestions${insightBadgeLabel}`}
          title="Insights & Suggestions — sentence-form patterns, hypotheses & next steps"
        >
          <Lightbulb size={15} aria-hidden />
          <span>Insights</span>
          {insightBadgeCount > 0 ? (
            <span className={`insight-badge${actionableInsightCount > 0 ? " is-suggested" : ""}`}>
              {insightBadgeCount}
            </span>
          ) : null}
        </button>

        {themes.length > 0 ? (
          <div className="themes-menu" ref={themesMenuRef}>
            {activeTheme === null ? (
              <button
                type="button"
                className={`action-button themes-button${themesOpen ? " is-active" : ""}`}
                onClick={toggleThemes}
                aria-expanded={themesOpen}
                aria-haspopup="dialog"
                title="Filter by theme"
              >
                <Tag size={15} aria-hidden />
                <span>Themes</span>
                <span className="theme-count-badge">{themes.length}</span>
              </button>
            ) : (
              <div className={`active-theme-chip${themesOpen ? " is-open" : ""}`}>
                <button
                  type="button"
                  className="active-theme-chip-main"
                  onClick={toggleThemes}
                  aria-expanded={themesOpen}
                  aria-haspopup="dialog"
                  title="Filter by theme"
                >
                  <Tag size={14} aria-hidden />
                  <span className="active-theme-chip-label">{activeTheme}</span>
                  <span className="theme-count-badge">{activeThemeCount}</span>
                </button>
                <button
                  type="button"
                  className="active-theme-chip-clear"
                  onClick={() => selectTheme(null)}
                  aria-label="Clear theme filter"
                  title="Clear theme filter"
                >
                  <X size={13} aria-hidden />
                </button>
              </div>
            )}
            {themesOpen ? (
              <div className="themes-popover" role="dialog" aria-label="Filter by theme">
                <input
                  className="themes-search"
                  type="text"
                  autoFocus
                  value={themeQuery}
                  onChange={(event) => setThemeQuery(event.target.value)}
                  placeholder="Filter themes..."
                  aria-label="Filter themes"
                />
                <div className="themes-list">
                  <button
                    type="button"
                    className={`themes-option${activeTheme === null ? " is-active" : ""}`}
                    onClick={() => selectTheme(null)}
                    aria-pressed={activeTheme === null}
                  >
                    <span className="themes-option-name">All themes</span>
                    {activeTheme === null ? (
                      <Check size={13} className="themes-option-check" aria-hidden />
                    ) : null}
                  </button>
                  {visibleThemes.map((entry) => {
                    const active = activeTheme === entry.theme;
                    return (
                      <button
                        key={entry.theme}
                        type="button"
                        className={`themes-option${active ? " is-active" : ""}`}
                        onClick={() => selectTheme(entry.theme)}
                        aria-pressed={active}
                      >
                        <span className="themes-option-name">{entry.theme}</span>
                        <span className="themes-option-count">· {entry.count}</span>
                        {active ? <Check size={13} className="themes-option-check" aria-hidden /> : null}
                      </button>
                    );
                  })}
                </div>
                {visibleThemes.length === 0 ? (
                  <p className="themes-empty">No themes match.</p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <button
          type="button"
          className="action-button action-button-upload action-compact"
          onClick={() => uploadInputRef.current?.click()}
          disabled={uploading}
          title="Upload a local file"
          aria-label="Upload file"
        >
          {uploading ? <Loader2 size={15} className="spin" aria-hidden /> : <Upload size={15} aria-hidden />}
          <span className="action-label-secondary">Upload</span>
        </button>
        <input
          ref={uploadInputRef}
          className="hidden-file-input"
          type="file"
          accept={MEDIA_ACCEPT}
          onChange={handleUploadInputChange}
          aria-hidden
          tabIndex={-1}
        />

        <button
          type="button"
          className="action-button action-compact"
          onClick={onAddNote}
          disabled={addingNote}
          title="Add a blank note"
          aria-label="Add note"
        >
          {addingNote ? <Loader2 size={15} className="spin" aria-hidden /> : <Plus size={15} aria-hidden />}
          <span className="action-label-secondary">Note</span>
        </button>

        <button
          type="button"
          className="action-button action-compact"
          onClick={onTidy}
          disabled={tidying}
          title="Tidy unpinned layout"
          aria-label="Tidy layout"
        >
          {tidying ? <Loader2 size={15} className="spin" aria-hidden /> : <Sparkles size={15} aria-hidden />}
          <span className="action-label-secondary">Tidy</span>
        </button>

        <button type="button" className="action-button" onClick={onOrganize} disabled={organizing} title="Find themes across board">
          {organizing ? <Loader2 size={15} className="spin" aria-hidden /> : <Layers size={15} aria-hidden />}
          <span>Find Themes</span>
        </button>

        <button
          type="button"
          className={`action-button action-compact${tweakOpen ? " is-active" : ""}`}
          onClick={onToggleTweak}
          aria-expanded={tweakOpen}
          title="Ask AI to tweak the map"
          aria-label="Tweak map"
        >
          <Wand2 size={15} aria-hidden />
          <span className="action-label-secondary">Tweak</span>
        </button>

        <button
          type="button"
          className={`action-button${proposalPulse ? " is-pulsing" : ""}`}
          onClick={onOpenProposals}
          aria-label={`Proposals${proposalCount > 0 ? ` (${proposalCount} pending)` : ""}`}
        >
          <span>Proposals</span>
          {proposalCount > 0 ? <span className="proposal-badge">{proposalCount}</span> : null}
        </button>

        <button
          type="button"
          className="action-button action-compact"
          onClick={onUndo}
          disabled={snapshots.length < 2}
          title={snapshots.length >= 2 ? "Undo (restore previous snapshot)" : "No previous snapshot yet"}
          aria-label="Undo"
        >
          <Undo2 size={15} aria-hidden />
          <span className="action-label-secondary">Undo</span>
        </button>

        <button
          type="button"
          className={`action-button action-compact${timelineOpen ? " is-active" : ""}`}
          onClick={onToggleTimeline}
          disabled={snapshots.length === 0}
          aria-pressed={timelineOpen}
          title={snapshots.length === 0 ? "No snapshots yet" : "Replay the snapshot timeline"}
          aria-label="Timeline"
        >
          <Clock size={15} aria-hidden />
          <span className="action-label-secondary">Timeline</span>
        </button>

        <details className="history-menu">
          <summary className="action-button action-compact" aria-label="Snapshot history" title="Snapshot history">
            <History size={15} aria-hidden />
            <span className="action-label-secondary">History</span>
          </summary>
          <div className="history-popover">
            {snapshots.length === 0 ? (
              <p className="history-empty">No snapshots yet.</p>
            ) : (
              <ul className="history-list">
                {snapshots.map((snapshot) => (
                  <li key={snapshot.id}>
                    <button type="button" className="history-item" onClick={() => onRestoreSnapshot(snapshot.id)}>
                      <span className="history-summary">{snapshot.summary}</span>
                      <span className="history-meta">
                        {snapshot.actor} · {formatRelative(snapshot.created_at)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>

        {authRequired ? (
          <button type="button" className="logout-button" onClick={onLogout} title="Sign out" aria-label="Sign out">
            <LogOut size={15} aria-hidden />
          </button>
        ) : null}
      </nav>

      {tweakOpen ? (
        <form className="tweak-bar" onSubmit={submitTweak}>
          <input
            className="tweak-input"
            type="text"
            autoFocus
            value={tweakDraft}
            onChange={(event) => setTweakDraft(event.target.value)}
            placeholder='Tell the board what to change — e.g. "group the reading ideas"'
            aria-label="Tweak instruction"
          />
          <button type="submit" className="tweak-submit" disabled={tweakSubmitting}>
            {tweakSubmitting ? <Loader2 size={14} className="spin" aria-hidden /> : "Apply"}
          </button>
        </form>
      ) : null}
    </header>
  );
}
