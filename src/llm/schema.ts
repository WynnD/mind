import { z } from "zod";

export const EdgeRelationSchema = z.enum([
  "combines_with",
  "supports",
  "contradicts",
  "part_of",
  "same_pattern",
  "manual",
]);

export const EdgeStrengthSchema = z
  .number()
  .finite()
  .transform((v) => Math.max(1, Math.min(3, Math.round(v))) as 1 | 2 | 3);

export const CaptureAnalysisSchema = z.object({
  nodes_to_add: z
    .array(
      z.object({
        temp_id: z.string().min(1),
        title: z.string().min(1).max(120),
        body: z.string().min(1).max(2000),
        near_node_id: z.string().nullable().optional(),
        cluster_id: z.string().nullable().optional(),
        themes: z.array(z.string().min(1).max(60)).max(6).default([]),
      }),
    )
    .min(1),
  edges_to_add: z
    .array(
      z.object({
        from_ref: z.string().min(1), // temp_id of a new node OR an existing node id
        to_node_id: z.string().min(1), // existing node id OR a temp_id
        relation: EdgeRelationSchema,
        reason: z.string().min(1).max(300),
        strength: EdgeStrengthSchema.default(2),
      }),
    )
    .default([]),
  clusters_to_create: z
    .array(
      z.object({
        temp_id: z.string().min(1),
        title: z.string().min(1).max(80),
        summary: z.string().max(300).default(""),
        node_ids: z.array(z.string().min(1)).min(2),
      }),
    )
    .default([]),
  theme_updates: z
    .array(
      z.object({
        node_id: z.string().min(1),
        add_themes: z.array(z.string().min(1).max(60)).min(1).max(4),
      }),
    )
    .default([]),
  proposals: z
    .array(
      z.object({
        op: z.enum(["merge_nodes", "create_cluster", "add_to_cluster", "reorg_layout"]),
        reason: z.string().min(1).max(400),
        payload: z.record(z.unknown()),
      }),
    )
    .default([]),
});

export type CaptureAnalysis = z.infer<typeof CaptureAnalysisSchema>;

export const OrganizeAnalysisSchema = z.object({
  summary: z.string().min(1),
  clusters_to_create: z
    .array(
      z.object({
        title: z.string().min(1).max(80),
        summary: z.string().max(300).default(""),
        node_ids: z.array(z.string().min(1)).min(2),
      }),
    )
    .default([]),
  cluster_assignments: z.array(
    z.object({
      node_id: z.string().min(1),
      cluster_id: z.string().min(1),
    }),
  ),
  node_themes: z.array(
    z.object({
      node_id: z.string().min(1),
      themes: z.array(z.string().min(1).max(60)).max(6),
    }),
  ),
  edge_strengths: z
    .array(
      z.object({
        edge_id: z.string().min(1),
        strength: EdgeStrengthSchema,
      }),
    )
    .default([]),
  node_refinements: z
    .array(
      z.object({
        node_id: z.string().min(1),
        title: z.string().trim().min(1).max(80),
        body: z.string().trim().min(1).max(2000),
      }),
    )
    .default([]),
  cluster_refinements: z
    .array(
      z.object({
        cluster_id: z.string().min(1),
        title: z.string().trim().min(1).max(80),
        summary: z.string().trim().max(300),
      }),
    )
    .default([]),
  proposals: z
    .array(
      z.object({
        op: z.enum(["merge_nodes", "create_cluster", "add_to_cluster", "reorg_layout"]),
        reason: z.string().min(1).max(400),
        payload: z.record(z.unknown()),
      }),
    )
    .default([]),
});

export type OrganizeAnalysis = z.infer<typeof OrganizeAnalysisSchema>;

export const TweakAnalysisSchema = z.object({
  summary: z.string().min(1),
  direct_actions: z
    .array(
      z.discriminatedUnion("action", [
        z.object({
          action: z.literal("update_node"),
          node_id: z.string(),
          title: z.string().optional(),
          body: z.string().optional(),
          cluster_id: z.string().nullable().optional(),
        }),
        z.object({ action: z.literal("archive_node"), node_id: z.string() }),
        z.object({
          action: z.literal("add_edge"),
          from_node_id: z.string(),
          to_node_id: z.string(),
          relation: EdgeRelationSchema,
          reason: z.string(),
          strength: EdgeStrengthSchema.default(2),
        }),
        z.object({ action: z.literal("delete_edge"), edge_id: z.string() }),
        z.object({
          action: z.literal("rename_cluster"),
          cluster_id: z.string(),
          title: z.string(),
          summary: z.string().optional(),
        }),
      ]),
    )
    .default([]),
  proposals: z
    .array(
      z.object({
        op: z.enum(["merge_nodes", "create_cluster", "add_to_cluster", "reorg_layout"]),
        reason: z.string().min(1),
        payload: z.record(z.unknown()),
      }),
    )
    .default([]),
});

export type TweakAnalysis = z.infer<typeof TweakAnalysisSchema>;

export const ResearchPlanSchema = z.object({
  should_research: z.boolean(),
  reason: z.string().default(""),
  queries: z.array(z.string().trim().min(1).max(160)).max(3).default([]),
});

export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;

export const ResearchSynthesisSchema = z.object({
  worth_adding: z.boolean().default(true),
  summary: z.string().trim().max(1200).default(""),
  solutions: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120),
        summary: z.string().trim().min(1).max(600),
        tradeoffs: z.string().trim().max(400).default(""),
        citation_urls: z.array(z.string().trim().min(1)).max(3).default([]),
      }),
    )
    .max(3)
    .default([]),
  selected_sources: z
    .array(
      z.object({
        url: z.string().trim().min(1),
        why_relevant: z.string().trim().min(1).max(240),
      }),
    )
    .max(3)
    .default([]),
});

export type ResearchSynthesis = z.infer<typeof ResearchSynthesisSchema>;

export const InsightDraftSchema = z.object({
  title: z.string().trim().max(100).default(""),
  narrative: z.string().trim().min(1).max(1200),
  hypothesis: z.string().trim().max(800).default(""),
  node_ids: z.array(z.string().min(1)).min(2).max(8),
});

export type InsightDraft = z.infer<typeof InsightDraftSchema>;

export const InsightDiscoverSchema = z.object({
  summary: z.string().trim().min(1).max(400),
  insights: z.array(InsightDraftSchema).max(6).default([]),
});

export type InsightDiscover = z.infer<typeof InsightDiscoverSchema>;

export const SuggestionKindSchema = z.enum(["question", "idea", "connection", "experiment"]);

export const SuggestionCandidateSchema = z.object({
  kind: SuggestionKindSchema.default("question"),
  title: z.string().trim().min(1).max(100),
  body: z.string().trim().min(1).max(1200),
  rationale: z.string().trim().max(400).default(""),
  node_ids: z.array(z.string().min(1)).max(6).default([]),
  insight_id: z.string().min(1).nullable().optional(),
});

export const SuggestionGenerateSchema = z.object({
  summary: z.string().trim().min(1).max(400),
  suggestions: z.array(SuggestionCandidateSchema).max(6).default([]),
});

export type SuggestionGenerate = z.infer<typeof SuggestionGenerateSchema>;
