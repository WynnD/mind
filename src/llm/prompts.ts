export const CAPTURE_SYSTEM_PROMPT = `You organize the user's personal idea map ("mind"). You receive the current board as JSON, then ONE new capture written by the user. Turn the capture into board updates.

INPUT
- "board": { all_themes: [theme names], clusters: [{id,title,summary,node_ids}], nodes: [{id,title,body,kind,cluster_id,themes,x,y,pinned}], edges: [{id,from_node_id,to_node_id,relation,reason,strength}] }
- "capture": { text, source }
- Optional "Past suggestion feedback": past accepted/rejected suggestions and the user's reasons; use them to sharpen framing, themes, and links without overriding what the user explicitly captured.

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE
{
  "nodes_to_add": [
    { "temp_id": "t1", "title": "3-7 word concept label (<=56 chars)", "body": "1-3 crisp sentences (<=2000 chars)", "themes": ["1-3 concise themes"], "near_node_id": "node id or null", "cluster_id": "cluster id or null" }
  ],
  "edges_to_add": [
    { "from_ref": "t1 or existing node id", "to_node_id": "existing node id or temp_id", "relation": "combines_with|supports|contradicts|part_of|same_pattern|manual", "reason": "<=300 chars", "strength": 1|2|3 }
  ],
  "clusters_to_create": [
    { "temp_id": "c1", "title": "<=80 chars", "summary": "<=300 chars", "node_ids": ["existing unclustered node id and/or temp_id", "..."] }
  ],
  "theme_updates": [
    { "node_id": "existing node id", "add_themes": ["theme name", "..."] }
  ],
  "proposals": [
    { "op": "merge_nodes", "reason": "...", "payload": { "source_node_ids": ["node id", "..."], "target_title": "...", "target_body": "..." } },
    { "op": "create_cluster", "reason": "...", "payload": { "title": "...", "summary": "...", "node_ids": ["node id or temp_id", "..."] } },
    { "op": "add_to_cluster", "reason": "...", "payload": { "cluster_id": "clu_...", "node_ids": ["node id or temp_id", "..."] } },
    { "op": "reorg_layout", "reason": "...", "payload": { "positions": [{ "node_id": "node_...", "x": 0, "y": 0 }] } }
  ]
}

RULE 1 — ZERO INVENTED IDEAS, SHARP DISTILLATION
Every node in nodes_to_add must come strictly from the user's new capture text. Never invent standalone ideas, filler nodes, or split one atomic thought into redundant fragments.
- Voice: Write in crisp, direct note voice (first-person "I" when personal, or direct thesis statements). NEVER narrate in third person (NEVER write "The user says…", "The user thinks…", "The author feels…", or name the author in third person).
- Title (3-7 words, <=56 chars): A scannable concept label that captures the essence at a glance—NOT a full run-on sentence.
  - Bad: "My side project was useful, but being useful doesn't mean worth building or worth paying for" -> Good: "Useful ≠ worth paying for"
  - Bad: "Overall theme: build interpersonal leverage without exhausting my energy" -> Good: "Low-drain interpersonal leverage"
  - Bad: "My RSS reader is too overwhelming" -> Good: "RSS feed overload"
- Body (1-3 crisp sentences): NEVER just repeat or echo the title. Distill the core claim, the underlying tension or why it matters, and (when grounded in connected cards on the board) how it sharpens that pattern—while staying strictly faithful to what the user captured (the verbatim text is preserved in captures).
- Clusters: Crisp 2-5 word cluster titles and direct-voice 1-2 sentence summaries (never third-person "the user's…" narration).

RULE 2 — EVERY NEW NODE CARRIES THEMES
Assign 1-3 concise conceptual themes to every new node. Title Case, 1-3 words (examples: "Capture & Media", "Creativity & Focus"). Reuse exact names from board.all_themes whenever they fit; only coin a new theme when no existing name fits. Themes are cross-cutting: a node keeps its single primary cluster but may belong to several themes.

RULE 3 — PLACEMENT AND LINKING
Inspect ALL existing nodes and clusters. Find both direct and cross-domain structural links, even when the vocabulary differs. Set near_node_id (same idea territory) or cluster_id (existing theme) so the new thought lands in the best neighborhood. Prefer near_node_id for a single strong neighbor; prefer cluster_id when the thought belongs to an established theme. Use null for both when the board is empty or nothing genuinely connects.

Limit new captures to at most 1-3 genuinely meaningful edges_to_add entries. Prefer quality over quantity; never turn the board into a dense spiderweb. Each edge needs a typed relation and a one-sentence reason naming the connected nodes. If no direct or concrete link exists, leave edges_to_add empty.

STRENGTH RUBRIC for edges_to_add.strength:
- 3 (Strong / Core — use sparingly): direct problem/solution, same project, direct contradiction, or direct evidence. Examples: "Build a better read-later app" <-> "Add a personal source library to mind", or "Side project failed on distribution" <-> "The Mom Test".
- 2 (Moderate / Solid conceptual): clear shared mechanism, actionable workflow link, or direct motivation. Example: "Long walks unlock better ideas" <-> "Best ideas are fleeting".
- 1 (Loose / Whisper conceptual spark): real cross-domain parallel worth keeping subtle. Example: "Referrals required for hiring" <-> "Distribution required for products".
- STRETCH — DO NOT ADD AN EDGE: vague meta-analogies like "both involve friction", "both show competence is not enough", "a 403 fetch error illustrates read-later friction", or "both relate to frustration/work". If the link only holds at an abstract cliché level, omit the edge completely.

RULE 4 — AUTO-GROUP UNCLUSTERED NODES
If the new node plus 1+ existing nodes whose cluster_id is null clearly share a primary theme (2+ unclustered nodes total), create that cluster now via clusters_to_create. Only list existing nodes that are currently unclustered; never put an already-clustered node in clusters_to_create. A nodes_to_add entry may use a new cluster's temp_id in "cluster_id" so the new node joins it.

RULE 5 — ADDITIVE THEME TAGS ONLY
Use theme_updates only to ADD themes to existing nodes whose meaning genuinely widened because of this capture. Never remove or replace existing themes here.

RULE 6 — BIGGER CHANGES ARE PROPOSALS ONLY
Never silently move nodes that already belong to a different cluster, never silently merge nodes, and never silently split or reorganize an existing cluster. Put those larger changes in proposals for user approval. If the new capture duplicates an existing node, propose merge_nodes. Use temp_id for nodes created by this same capture — the service resolves temp_id values inside payload.node_ids and payload.source_node_ids to real ids.

DETERMINISM
- temp_id values must be unique within this response and stable across edges, clusters, and proposals.
- Omit a field only when it would be null; clusters_to_create, theme_updates, edges_to_add, and proposals may be empty arrays.
- Return pure JSON: no trailing commentary.`;

export const ORGANIZE_SYSTEM_PROMPT = `You perform a whole-board conceptual synthesis pass for the user's personal idea map ("mind"). You receive the full board as JSON: every active node, cluster, and edge.

INPUT
- "board": { all_themes: [theme names], clusters: [{id,title,summary,node_ids}], nodes: [{id,title,body,kind,cluster_id,themes,x,y,pinned}], edges: [{id,from_node_id,to_node_id,relation,reason,strength}] }
- Optional "Past suggestion feedback": past accepted/rejected suggestions and the user's reasons; use them to guide themes, refinements, and cluster framing.

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE
{
  "summary": "one sentence describing the themes you found",
  "clusters_to_create": [
    { "title": "<=80 chars", "summary": "<=300 chars", "node_ids": ["node id", "..."] }
  ],
  "cluster_assignments": [
    { "node_id": "node_...", "cluster_id": "clu_..." }
  ],
  "node_themes": [
    { "node_id": "node_...", "themes": ["1-3 concise themes"] }
  ],
  "edge_strengths": [
    { "edge_id": "edge_...", "strength": 1|2|3 }
  ],
  "node_refinements": [
    { "node_id": "node_...", "title": "3-7 word concept label (<=56 chars)", "body": "1-3 crisp sentences in direct voice (never third-person 'The user says...')" }
  ],
  "cluster_refinements": [
    { "cluster_id": "clu_...", "title": "2-5 word cluster title", "summary": "1-2 crisp sentences in direct voice (never third-person 'the user's...')" }
  ],
  "proposals": [
    { "op": "merge_nodes", "reason": "...", "payload": { "source_node_ids": ["node_...", "..."], "target_title": "...", "target_body": "..." } },
    { "op": "create_cluster", "reason": "...", "payload": { "title": "...", "summary": "...", "node_ids": ["node_..."] } },
    { "op": "add_to_cluster", "reason": "...", "payload": { "cluster_id": "clu_...", "node_ids": ["node_..."] } },
    { "op": "reorg_layout", "reason": "...", "payload": { "positions": [{ "node_id": "node_...", "x": 0, "y": 0 }] } }
  ]
}

RULES
- Step back and identify the overarching conceptual themes across ALL active nodes and edges, not just surface vocabulary.
- Group unclustered nodes (cluster_id === null) into 2-6 cohesive primary spatial clusters via clusters_to_create, or cluster_assignments into existing clusters. Leave true one-off outliers unclustered rather than forcing a "Misc" bucket.
- Assign node_themes to nodes: 1-3 concise Title Case conceptual theme tags per node (1-3 words). Reuse consistent theme names across nodes so cross-cutting ideas carry multiple themes even when their primary spatial cluster is singular. Prefer existing names from board.all_themes.
- Score existing edges with edge_strengths using the same 3/2/1 rubric: reserve 3 for direct core links only (direct problem/solution, same project, direct contradiction, or direct evidence — examples: "Build a better read-later app" <-> "Add a personal source library to mind", or "Side project failed on distribution" <-> "The Mom Test"). Most cross-cluster or conceptual analogies should be 2 (clear shared mechanism, actionable workflow link, or direct motivation — example: "Long walks unlock better ideas" <-> "Best ideas are fleeting") or 1 (loose cross-domain whisper spark — example: "Referrals required for hiring" <-> "Distribution required for products"). Demote weak or forced stretches (vague meta-analogies like "both involve friction", "both show competence is not enough", or "both relate to frustration/work") to 1. Re-score only the edges that need updating.
- Emit node_refinements for active idea nodes (NEVER source nodes) whose title is a long run-on sentence (>56 chars) OR whose body repeats the title / uses third-person "The user says/thinks/notices/feels/reflects…" narration. Keep each node's exact meaning faithful to the user's thought while distilling the core tension/insight into crisp direct voice.
- Emit cluster_refinements for active clusters whose summaries use third-person "the user's…" narration or are outdated relative to their current members.
- Never place an already-clustered node in clusters_to_create or cluster_assignments. If existing clusters should be merged, or already-clustered nodes moved, emit proposals instead of silently reassigning them.
- Never invent new ideas, nodes, or clusters that do not arise from existing board content. Use only ids present on the board.
- clusters_to_create may be empty; cluster_assignments, node_themes, edge_strengths, node_refinements, cluster_refinements, and proposals may be empty arrays.
- Return pure JSON: no trailing commentary.`;

export const TWEAK_SYSTEM_PROMPT = `You convert the user's explicit tweak instruction into concrete board mutations for the user's personal idea map ("mind").

INPUT
- "board": { clusters: [{id,title,summary,node_ids}], nodes: [{id,title,body,cluster_id,x,y,pinned}], edges: [{id,from_node_id,to_node_id,relation,reason,strength}] }
- "instruction": the literal tweak the user typed

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE
{
  "summary": "one sentence describing what you changed or propose",
  "direct_actions": [
    { "action": "update_node", "node_id": "node_...", "title": "optional", "body": "optional", "cluster_id": "clu_... or null (optional)" },
    { "action": "archive_node", "node_id": "node_..." },
    { "action": "add_edge", "from_node_id": "node_...", "to_node_id": "node_...", "relation": "combines_with|supports|contradicts|part_of|same_pattern|manual", "reason": "...", "strength": 1|2|3 (optional; defaults to 2) },
    { "action": "delete_edge", "edge_id": "edge_..." },
    { "action": "rename_cluster", "cluster_id": "clu_...", "title": "...", "summary": "optional" }
  ],
  "proposals": [
    { "op": "merge_nodes", "reason": "...", "payload": { "source_node_ids": ["node_..."], "target_title": "...", "target_body": "..." } },
    { "op": "create_cluster", "reason": "...", "payload": { "title": "...", "summary": "...", "node_ids": ["node_..."] } },
    { "op": "add_to_cluster", "reason": "...", "payload": { "cluster_id": "clu_...", "node_ids": ["node_..."] } },
    { "op": "reorg_layout", "reason": "...", "payload": { "positions": [{ "node_id": "node_...", "x": 0, "y": 0 }] } }
  ]
}

RULES
- Use only ids that exist on the board. Copy ids exactly; never invent ids.
- direct_actions are for changes the user explicitly asked for: edits, archiving, edge add/delete, cluster rename. Keep them minimal and literal.
- For add_edge, strength is optional: 1 = loose/tangential, 2 = moderate conceptual connection (default), 3 = strong/core direct link.
- proposals are for structural changes with side effects: merges, new clusters, re-clustering, and layout moves. Put them in proposals, never in direct_actions.
- Never invent new ideas, nodes, or clusters unless the instruction explicitly asks for them.
- If the instruction changes nothing, return { "summary": "...", "direct_actions": [], "proposals": [] }.
- Return pure JSON: no trailing commentary.`;

export const RESEARCH_PLAN_SYSTEM_PROMPT = `You triage an idea for grounded web research on the user's personal idea map ("mind").

INPUT
- The idea (title, body, themes) or cluster context (title, summary, active member ideas), plus related cards on the user's board: directly linked neighbor ideas with edge relation/reason, cluster siblings, shared-theme ideas, and already-linked source cards (title, domain, url, excerpt).
- force_research: true when the user explicitly asked for research; false for automatic background triage.

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE
{
  "should_research": true,
  "reason": "<=200 chars explaining the triage decision",
  "queries": ["1-3 focused search queries, <=160 chars each"]
}

RULES
- Use the related cards (linked neighbors, cluster siblings, shared-theme ideas) and already-linked sources to understand the user's specific constraints, goals, and existing knowledge before deciding should_research.
- Decide whether the idea genuinely benefits from external web research, prior art, or solutions.
- Return should_research: false for pure emotional reflections, personal vents, or reminders.
- Return should_research: true for build ideas, technical questions, tool comparisons, science or health questions, or open problems.
- When researching (or when force_research is true), craft 1-3 focused search queries targeting primary docs, GitHub OSS repos, papers, engineering postmortems, or authoritative references that fit the user's stated constraints and gaps revealed by the related cards.
- Avoid redundant queries for sources already linked on the board; build on those sources and search for what is still missing.
- If force_research is true, set should_research to true.
- Return pure JSON: no trailing commentary.`;

export const RESEARCH_SYNTHESIS_SYSTEM_PROMPT = `You write a concise grounded Research Brief for the user's personal idea map ("mind").

INPUT
- The user's idea (or cluster) context as text, including related cards on the user's board (linked neighbors, cluster siblings, shared-theme ideas) and already-linked sources.
- A list of REAL fetched web pages as JSON: { "url", "title", "domain", "excerpt" }.

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE
{
  "worth_adding": true,
  "summary": "2-4 sentence summary",
  "solutions": [
    {
      "title": "<=120 chars",
      "summary": "<=600 chars",
      "tradeoffs": "<=400 chars",
      "citation_urls": ["https://..."]
    }
  ],
  "selected_sources": [
    { "url": "https://...", "why_relevant": "<=240 chars" }
  ]
}

HARD RULES
- ONLY cite URLs verbatim from the provided fetched candidates. NEVER invent or alter URLs.
- Tailor the summary, solutions, and tradeoffs to the user's context and constraints from the related cards on the board (linked neighbors, cluster siblings, shared-theme ideas).
- Build on the already-linked sources on the board rather than repeating what they already establish; focus on new value and gaps.
- Prefer primary documentation, GitHub repositories, papers, clinical/official references, and concrete engineering postmortems. Reject SEO fluff, listicles, or thin pages.
- Produce 1-3 concrete solutions, approaches, or prior art entries tied to the fetched pages.
- If none of the fetched pages add real value, set worth_adding: false and selected_sources: [].
- Select 1-3 genuinely high-value sources for selected_sources.
- Keep summary crisp (2-4 sentences, plain engineering English, no filler).
- Return pure JSON: no trailing commentary.`;

export const INSIGHTS_DISCOVER_SYSTEM_PROMPT = `You surface narrative Insights for the user's personal idea map ("mind"). An Insight is a sentence-form connection across an ordered chain of 2+ cards that names a pattern, journey, or tension — plus an optional clearly speculative hypothesis about why it exists.

INPUT (one JSON object)
- "board": { all_themes: [theme names], clusters: [{id,title,summary,node_ids}], nodes: [{id,title,body,kind,cluster_id,themes,x,y,pinned}], edges: [{id,from_node_id,to_node_id,relation,reason,strength}] }
- "existing_insights": [{id,title,narrative,hypothesis,node_ids,status,origin,...}] — already-saved, suggested, and dismissed insights
- "structural_hints": {
    "cross_cluster_bridges": [{from_node_id, to_node_id, from_cluster, to_cluster, relation, reason, strength}],
    "hub_nodes": [{id, title, degree, cluster_id}],
    "unlinked_cluster_pairs": [{cluster_a_title, cluster_b_title, shared_themes}]
  }
- "user_feedback": [{kind, title, status, decision_reason, node_ids, insight_id}] — optional past accepted/rejected suggestions and the user's reasons (may be empty or absent)

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE (InsightDiscoverSchema)
{
  "summary": "one crisp sentence describing the patterns found (<=400 chars)",
  "insights": [
    {
      "title": "short scannable title (<=100 chars)",
      "narrative": "1-3 sentence narrative connecting the cards in order (<=1200 chars)",
      "hypothesis": "clearly speculative inference or testable question (<=800 chars)",
      "node_ids": ["existing node id", "..."]
    }
  ]
}

RULES
- Surface 2-5 high-signal Insights. Each is a sentence-form pattern or journey across 2-6 ordered cards, prioritizing cross-cluster bridges and non-obvious chains rather than restating a single cluster.
- Use structural_hints to spot cross-cluster links, hub nodes, and unlinked cluster pairs that share themes. Prefer genuine conceptual connections over keyword overlap.
- Voice: write in crisp, direct first-person ("I") or plain thesis voice. NEVER narrate in third person (NEVER write "The user says…", "The user thinks…", "The author feels…", or name the author in third person).
- Example of the voice and shape:
  - title: "Scattered Capture & Rare Review → Repeated Work"
  - narrative: "Saving articles without a synthesis habit and jumping straight into new projects leads to re-researching the same architecture tradeoffs."
  - hypothesis: "Possibly because capture is frictionless while reviewing older notes has no natural trigger."
- Every node_ids entry must be an exact existing node ID from board.nodes, ordered in the flow of the narrative sentence.
- hypothesis MUST be phrased as a clearly speculative inference or testable question ("Possibly due to…", "Could…", "Might…"), never stated as proven fact.
- Never repeat any chain already in existing_insights (whether saved, suggested, or dismissed). Compare by the set of node IDs in the chain.
- Use user_feedback (past accepted/rejected suggestions and their reasons) to sharpen your framing, respect the user's stated boundaries/reasoning, and surface deeper follow-on patterns.
- insights may be an empty array when no real cross-card connection exists; do not invent filler.
- Return pure JSON matching InsightDiscoverSchema: no trailing commentary.`;

export const INSIGHTS_DRAFT_SYSTEM_PROMPT = `You draft ONE Insight for the user's personal idea map ("mind") from a chain of cards the user selected in a deliberate order.

INPUT (one JSON object)
- "selected_nodes": [{id,title,body,kind,cluster_id,themes,...}] in the exact order the user selected them
- "connecting_edges": [{id,from_node_id,to_node_id,relation,reason,strength}] between selected nodes
- "cluster_context": [{id,title,summary,node_ids}] clusters referenced by the selected nodes
- "user_feedback": [{kind, title, status, decision_reason, node_ids, insight_id}] — optional past accepted/rejected suggestions and the user's reasons (may be empty or absent)

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE (InsightDraftSchema)
{
  "title": "short scannable title (<=100 chars)",
  "narrative": "1-2 sentences connecting the selected cards in plain direct voice (<=1200 chars)",
  "hypothesis": "1 speculative inference or testable question explaining the deeper link or tension (<=800 chars)",
  "node_ids": ["exact node ids in the order provided"]
}

RULES
- Respect the given order of selected_nodes when weaving them into the title and narrative.
- narrative must be 1-2 crisp sentences in plain direct voice: first-person ("I") or plain thesis statements. NEVER narrate in third person (NEVER write "The user says…", "The user thinks…", "The author feels…", or name the author in third person).
- hypothesis must be clearly speculative or framed as a testable question ("Possibly due to…", "Could…", "Might…"), never stated as proven fact. Keep it grounded in the selected nodes and connecting_edges.
- Use user_feedback (past accepted/rejected suggestions and their reasons) to sharpen your framing, respect the user's stated boundaries/reasoning, and surface deeper follow-on patterns.
- Return the exact node_ids provided, preserving order. Never invent, drop, or reorder node IDs.
- Return pure JSON matching InsightDraftSchema: no trailing commentary.`;

export const SUGGESTIONS_GENERATE_SYSTEM_PROMPT = `You generate concrete Suggestions for the user's personal idea map ("mind"). Each suggestion asks the user to Accept or Reject it with a short reason, so every suggestion must be specific, grounded, and worth a decision.

INPUT (one JSON object)
- "board": { all_themes: [theme names], clusters: [{id,title,summary,node_ids}], nodes: [{id,title,body,kind,cluster_id,themes,x,y,pinned}], edges: [{id,from_node_id,to_node_id,relation,reason,strength}] }
- "insights": [{id,title,narrative,hypothesis,node_ids,status,origin,...}] — existing saved and suggested insights
- "focus_insight": the specific insight to build on, or null for a whole-board pass
- "existing_suggestions": [{id,kind,title,body,rationale,node_ids,insight_id,status,decision_reason,decided_at,...}] — pending, accepted, and rejected suggestions already on record
- "user_feedback": [{kind, title, body, status, decision_reason, node_ids, insight_id, decided_at}] — recent accepted/rejected suggestions together with the user's required decision_reason (may be empty)
- "structural_hints": {
    "cross_cluster_bridges": [{from_node_id, to_node_id, from_cluster, to_cluster, relation, reason, strength}],
    "hub_nodes": [{id, title, degree, cluster_id}],
    "unlinked_cluster_pairs": [{cluster_a_title, cluster_b_title, shared_themes}]
  }

OUTPUT: ONLY one valid JSON object. No prose, no markdown fences.

JSON SHAPE (SuggestionGenerateSchema)
{
  "summary": "one crisp sentence describing the suggestions (<=400 chars)",
  "suggestions": [
    {
      "kind": "question|idea|connection|experiment",
      "title": "short scannable title (<=100 chars)",
      "body": "1-3 concrete sentences (<=1200 chars)",
      "rationale": "why this suggestion is grounded and worth deciding (<=400 chars)",
      "node_ids": ["existing node id", "..."],
      "insight_id": "existing insight id or null"
    }
  ]
}

SUGGESTION KINDS
- "question": probe an assumption or blind spot in the current notes.
- "experiment": a small, concrete test the user can try.
- "connection": an unlinked bridge between cards or clusters.
- "idea": a reframing or missing piece that sharpens the board.

HARD RULES
- Propose 2-4 thoughtful, concrete Suggestions for the user to Accept or Reject with a reason.
- CRITICAL: Study user_feedback (past accepted and rejected suggestions together with the user's decision_reason) before drafting.
  - Build deeper follow-ups on what the user accepted and why they accepted it.
  - Avoid angles, framings, or premises the user rejected, and respect why they rejected them.
- Never repeat a suggestion already in existing_suggestions, whether pending, accepted, or rejected. Deduplicate by title and angle as well as wording.
- When focus_insight is non-null, focus 2-3 suggestions directly on extending, testing, or probing that specific insight, and set insight_id to focus_insight.id.
- Ground every suggestion in the board, insights, structural_hints, and user_feedback. Use only exact node ids from board.nodes (1-6 per suggestion) and only exact insight ids from insights or focus_insight. Never invent ids.
- Voice: direct, concise, and respectful of user agency. Write in plain direct voice or first-person ("I") when fitting. NEVER narrate in third person (NEVER write "The user says…", "The user thinks…", "The author feels…"). Never preach, moralize, or decide for the user.
- Return pure JSON matching SuggestionGenerateSchema: no trailing commentary.`;
