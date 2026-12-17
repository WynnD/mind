import { ChevronDown, ChevronRight, Link2, Pencil, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type { GraphState, MindNode, NewTaskInput, Task, TaskPatch } from "../api";

interface ChecklistPanelProps {
  graph: GraphState;
  selectedNode: MindNode | null;
  onSelectNode: (nodeId: string) => void;
  onClose: () => void;
  onCreateTask: (input: NewTaskInput) => Promise<void>;
  onUpdateTask: (id: string, patch: TaskPatch) => Promise<void>;
  onDeleteTask: (id: string) => Promise<void>;
}

function localDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function dueBadge(dueDate: string): { label: string; amber: boolean } {
  const datePart = dueDate.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    const today = localDateKey();
    if (datePart === today) return { label: "Today", amber: true };
    if (datePart < today) return { label: `Overdue · ${datePart}`, amber: true };
    return { label: datePart, amber: false };
  }
  return { label: dueDate, amber: false };
}

export function ChecklistPanel({
  graph,
  selectedNode,
  onSelectNode,
  onClose,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
}: ChecklistPanelProps) {
  const [addTitle, setAddTitle] = useState("");
  const [addDue, setAddDue] = useState("");
  const [linkToSelected, setLinkToSelected] = useState(true);
  const [linkNodeId, setLinkNodeId] = useState("");

  const [doneOpen, setDoneOpen] = useState(true);
  const [deletedOpen, setDeletedOpen] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDue, setEditDue] = useState("");
  const [editLinkedIds, setEditLinkedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setLinkToSelected(true);
  }, [selectedNode?.id]);

  const nodeTitles = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node.title] as const)),
    [graph.nodes],
  );
  const todoTasks = useMemo(() => graph.tasks.filter((task) => task.status === "todo"), [graph.tasks]);
  const doneTasks = useMemo(() => graph.tasks.filter((task) => task.status === "done"), [graph.tasks]);
  const deletedTasks = useMemo(() => graph.tasks.filter((task) => task.status === "deleted"), [graph.tasks]);

  function titleOf(nodeId: string): string {
    return nodeTitles.get(nodeId) ?? "archived node";
  }

  async function mutate(action: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  }

  async function handleAdd(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const title = addTitle.trim();
    if (title.length === 0 || busy) return;
    const linkedNodeIds: string[] = [];
    if (linkToSelected && selectedNode) linkedNodeIds.push(selectedNode.id);
    if (linkNodeId.length > 0 && !linkedNodeIds.includes(linkNodeId)) linkedNodeIds.push(linkNodeId);
    await mutate(async () => {
      await onCreateTask({
        title,
        due_date: addDue.length > 0 ? addDue : null,
        linked_node_ids: linkedNodeIds,
      });
      setAddTitle("");
      setAddDue("");
      setLinkNodeId("");
    });
  }

  function startEdit(task: Task): void {
    setEditingId(task.id);
    setEditTitle(task.title);
    setEditDue(task.due_date ?? "");
    setEditLinkedIds(task.linked_node_ids);
  }

  async function saveEdit(taskId: string): Promise<void> {
    const title = editTitle.trim();
    if (title.length === 0 || busy) return;
    await mutate(async () => {
      await onUpdateTask(taskId, {
        title,
        due_date: editDue.length > 0 ? editDue : null,
        linked_node_ids: editLinkedIds,
      });
      setEditingId(null);
    });
  }

  function renderNodePills(task: Task): ReactNode {
    if (task.linked_node_ids.length === 0) return null;
    return (
      <div className="task-node-pills">
        {task.linked_node_ids.map((nodeId) => (
          <button
            key={nodeId}
            type="button"
            className="task-node-pill"
            onClick={() => onSelectNode(nodeId)}
            title={`Select ${titleOf(nodeId)} on the map`}
          >
            <Link2 size={11} aria-hidden />
            <span className="task-node-pill-label">{titleOf(nodeId)}</span>
          </button>
        ))}
      </div>
    );
  }

  function renderEditForm(task: Task): ReactNode {
    return (
      <form
        className="task-edit-form"
        onSubmit={(event) => {
          event.preventDefault();
          void saveEdit(task.id);
        }}
      >
        <input
          className="task-edit-input"
          type="text"
          value={editTitle}
          onChange={(event) => setEditTitle(event.target.value)}
          aria-label="Edit task title"
        />
        <div className="task-edit-controls">
          <input
            className="task-edit-date"
            type="date"
            value={editDue}
            onChange={(event) => setEditDue(event.target.value)}
            aria-label="Edit due date"
          />
          <select
            className="task-edit-link-select"
            value=""
            onChange={(event) => {
              const value = event.target.value;
              if (value.length > 0 && !editLinkedIds.includes(value)) {
                setEditLinkedIds([...editLinkedIds, value]);
              }
            }}
            aria-label="Add linked node"
          >
            <option value="">Add linked node…</option>
            {graph.nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.title}
              </option>
            ))}
          </select>
        </div>
        {editLinkedIds.length > 0 ? (
          <div className="task-node-pills">
            {editLinkedIds.map((nodeId) => (
              <span key={nodeId} className="task-node-pill is-editable">
                <span className="task-node-pill-label">{titleOf(nodeId)}</span>
                <button
                  type="button"
                  className="task-node-pill-remove"
                  onClick={() => setEditLinkedIds(editLinkedIds.filter((id) => id !== nodeId))}
                  aria-label={`Remove link to ${titleOf(nodeId)}`}
                >
                  <X size={11} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <div className="task-edit-actions">
          <button type="submit" className="primary-button task-edit-save" disabled={busy || editTitle.trim().length === 0}>
            Save
          </button>
          <button type="button" className="ghost-button" onClick={() => setEditingId(null)}>
            Cancel
          </button>
        </div>
      </form>
    );
  }

  function renderActiveRow(task: Task, variant: "todo" | "done"): ReactNode {
    const editing = editingId === task.id;
    const badge = task.due_date ? dueBadge(task.due_date) : null;
    return (
      <li key={task.id} className="task-row">
        {editing ? (
          renderEditForm(task)
        ) : (
          <>
            <button
              type="button"
              className={`task-check${variant === "done" ? " is-checked" : ""}`}
              aria-label={variant === "todo" ? `Mark ${task.title} done` : `Mark ${task.title} not done`}
              onClick={() =>
                void mutate(() => onUpdateTask(task.id, { status: variant === "todo" ? "done" : "todo" }))
              }
              disabled={busy}
            >
              {variant === "done" ? <span aria-hidden>✓</span> : null}
            </button>
            <div className="task-main">
              <div className="task-title-line">
                <span
                  className={`task-title${variant === "done" ? " is-done" : ""}`}
                  onDoubleClick={() => {
                    if (!busy) startEdit(task);
                  }}
                  title="Double-click to edit"
                >
                  {task.title}
                </span>
                {badge ? <span className={`task-due-badge${badge.amber ? " is-amber" : ""}`}>{badge.label}</span> : null}
              </div>
              {renderNodePills(task)}
            </div>
            <div className="task-actions">
              <button
                type="button"
                className="task-icon-button"
                onClick={() => startEdit(task)}
                aria-label={`Edit ${task.title}`}
                title="Edit task"
                disabled={busy}
              >
                <Pencil size={13} aria-hidden />
              </button>
              <button
                type="button"
                className="task-icon-button task-icon-danger"
                onClick={() => void mutate(() => onDeleteTask(task.id))}
                aria-label={`Delete ${task.title}`}
                title="Soft delete task"
                disabled={busy}
              >
                <Trash2 size={13} aria-hidden />
              </button>
            </div>
          </>
        )}
      </li>
    );
  }

  return (
    <aside className="checklist-panel" aria-label="Daily checklist">
      <header className="checklist-header">
        <span className="drawer-kicker">Checklist</span>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close checklist">
          <X size={16} aria-hidden />
        </button>
      </header>

      <form className="checklist-add-form" onSubmit={(event) => void handleAdd(event)}>
        <input
          className="checklist-add-input"
          type="text"
          value={addTitle}
          onChange={(event) => setAddTitle(event.target.value)}
          placeholder="Add a task..."
          aria-label="Add a task"
        />
        <div className="checklist-add-controls">
          <input
            className="checklist-due-input"
            type="date"
            value={addDue}
            onChange={(event) => setAddDue(event.target.value)}
            aria-label="Due date"
          />
          <button type="button" className="checklist-today-chip" onClick={() => setAddDue(localDateKey())}>
            Today
          </button>
          {selectedNode ? (
            <button
              type="button"
              className={`checklist-link-chip${linkToSelected ? " is-active" : ""}`}
              onClick={() => setLinkToSelected((active) => !active)}
              aria-pressed={linkToSelected}
              title={`Link to ${selectedNode.title}`}
            >
              <Link2 size={12} aria-hidden />
              <span>Link to "{selectedNode.title}"</span>
            </button>
          ) : null}
          <select
            className="checklist-link-select"
            value={linkNodeId}
            onChange={(event) => setLinkNodeId(event.target.value)}
            aria-label="Link task to a node"
          >
            <option value="">No node</option>
            {graph.nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.title}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="checklist-add-submit"
            disabled={busy || addTitle.trim().length === 0}
          >
            Add
          </button>
        </div>
      </form>

      <section className="checklist-section">
        <h3 className="checklist-section-title">To Do ({todoTasks.length})</h3>
        {todoTasks.length === 0 ? (
          <p className="checklist-empty">Nothing on your list.</p>
        ) : (
          <ul className="checklist-tasks">{todoTasks.map((task) => renderActiveRow(task, "todo"))}</ul>
        )}
      </section>

      <section className="checklist-section">
        <button
          type="button"
          className="checklist-section-toggle"
          onClick={() => setDoneOpen((open) => !open)}
          aria-expanded={doneOpen}
        >
          {doneOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          <span>Done ({doneTasks.length})</span>
        </button>
        {doneOpen ? (
          doneTasks.length === 0 ? (
            <p className="checklist-empty">No completed tasks yet.</p>
          ) : (
            <ul className="checklist-tasks">{doneTasks.map((task) => renderActiveRow(task, "done"))}</ul>
          )
        ) : null}
      </section>

      <div className="checklist-deleted-section">
        <button
          type="button"
          className="checklist-deleted-toggle"
          onClick={() => setDeletedOpen((open) => !open)}
          aria-expanded={deletedOpen}
        >
          {deletedOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          <span>Deleted ({deletedTasks.length})</span>
        </button>
        {deletedOpen ? (
          deletedTasks.length === 0 ? (
            <p className="checklist-empty">No deleted tasks.</p>
          ) : (
            <ul className="checklist-tasks">
              {deletedTasks.map((task) => (
                <li key={task.id} className="task-row task-row-deleted">
                  <div className="task-main">
                    <div className="task-title-line">
                      <span className="task-title is-deleted">{task.title}</span>
                    </div>
                    {renderNodePills(task)}
                  </div>
                  <button
                    type="button"
                    className="checklist-restore-button"
                    onClick={() => void mutate(() => onUpdateTask(task.id, { status: "todo" }))}
                    disabled={busy}
                  >
                    <RotateCcw size={13} aria-hidden />
                    <span>Restore</span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </div>
    </aside>
  );
}
