# Appeal Letter Assistant Design

The app provides a case workspace with chat alongside it. It turns a collection of source documents into cited medical-necessity arguments and an editable appeal letter. A reviewer inspects the arguments, supplies corrections, and downloads the letter.

1. Inputs and infrastructure

   A case contains generic documents with stable IDs, names, contents, formats, and provenance. There are no six required document slots. The supplied packet is the initial example. Uploaded sources can be JSON, Markdown, or plain text.

   Use the existing Next.js, TypeScript, Prisma, and shared Railway PostgreSQL setup. Domain model calls use the Vercel AI SDK with the OpenAI provider. Analysis uses `OPENAI_ANALYSIS_MODEL` (default `gpt-6.2-sol`), independently of the chat model. Keep the existing shared chat available alongside the case workspace. Analysis takes explicit case inputs rather than treating chat history as authoritative evidence.

2. Persistent records

   | Record | Contents |
   | --- | --- |
   | `Case` | ID, title, active document relations, current Policy reference, latest Run reference. |
   | `Document` | ID, case relation, name, format, immutable content, content hash, provenance, active flag, creation time, optional replaced-document reference. |
   | `Policy` | ID, exact source-document relations, scope, cited rule summary, rule tree, policy citation catalog, interpretation model and prompt version, creation time. |
   | `Run` | ID, case relation, unique request ID, Policy reference, exact input-document relations, previous Run reference, optional input ArchivedVersion reference, output type (`appeal` or `information_request`), PolicyPaths, case-evidence citation catalog, overall assessment, nullable information-request message, model and prompt version, creation time. |
   | `Draft` | Current output per case: text, originating Run reference, revision number, updated time. Appeal text is editable; information requests are read-only. |
   | `ArchivedVersion` | Immutable appeal or information-request text, originating Run reference, output/checkpoint kind, creation time, optional approval timestamp for letters. |

   These are ordinary relational records. Nested rule trees, paths, and citation catalogs use JSON columns with explicit TypeScript types and matching runtime validation schemas. IDs and relationships outside those structures use normal database columns and relations.

   `Run.message` maps to the existing database column `summary` using Prisma's `@map("summary")`. The migration only makes that column nullable, retaining its name and stored values while the deployed client still queries it. Application objects and APIs expose `message`.

   Save a Run only after its output validates successfully. Do not initially add execution `status`, `reason`, or `changeSummary` fields. Execution progress and errors belong in the request and interface. Existing chat messages remain separate from authoritative case records.

3. Immutable documents

   Editing a source means uploading a replacement with a new document ID. Retain the previous document so historical citations can still open it. Runs reference unchanged documents without copying their contents.

   A second analysis of the same packet reuses the same source IDs. Replacing one source adds one source record. Removing a document marks it inactive and retains its content and relations so citations in a Policy, Run, or archive still open the original source.

   The server records new uploads with uploaded-document provenance. Supplemental evidence can be uploaded as a new source or a replacement. Its stated authorship and corrections remain part of its immutable content; uploading it does not automatically resolve conflicting evidence.

4. Reusable Policy records

   `Policy` is the interpreted representation of the relevant policy provisions. The original policy text remains in immutable Documents. Policy content is independent of patient facts: it records scope, requirements, alternatives, definitions, and relevant exclusions.

   A Policy has its own immutable database record. Each Run references `policyId`; it does not contain another copy of the Policy.

   On the first manual analysis, the model can create the Policy alongside the case's PolicyPaths and draft in the same analysis operation. It writes the rule tree and a readable `Policy.summary` together. The summary describes the general rule, including nested requirements, alternatives, definitions, and exclusions; it contains no patient facts or patient-specific conclusions. It does not require a separate model call. Validate the entire result before publishing the new Policy, completed Run, and generated letter together.

   Subsequent runs receive the saved Policy and reuse its condition IDs and cited summary unchanged. New clinical evidence changes the supported paths, not the Policy. Changes to the analysis model or prompt do not automatically replace an existing Policy.

   Existing Policy records can have a null summary until an explicitly requested rebuild creates a new Policy with one. Do not replace a missing summary with the scope paragraph or a deterministic rendering of the tree, and do not silently rewrite a historical Policy.

   Replacing policy source material, correcting its interpretation, or changing its scope requires a new immutable Policy. This happens through an explicitly requested analysis or policy rebuild. A newly uploaded policy document is a candidate replacement, not an automatic change to the selected Policy. Historical Runs keep their original `policyId`.

   Source-document versions and scope determine whether an existing Policy is suitable for reuse. During manual analysis, check that the selected Policy still applies to the service under review.

5. Policy structure and citations

   Each Policy has an ID, scope, cited summary, source citation references, and a compact rule tree. Nodes have unique IDs, short descriptions, and policy citation references. A node is either a condition or an `all`/`any` group with children. Group descriptions name the relationship; condition descriptions state the requirement. Policy nodes contain no patient-specific truth assessments.

   In the Arguments tab, an appeal shows a Policy section directly below the determination and before the case-specific supporting evidence. An information request shows the same Policy section without a determination. It is one bordered disclosure, initially expanded, whose body displays only `Policy.summary` with clickable policy citations. The Policy heading and surrounding border mark its boundaries; clicking the heading collapses or reopens the entire policy explanation. Do not display a separate overall case assessment section, scope metadata, the rule tree, or nested `all`/`any` controls there. The stored tree remains available to validate the PolicyPaths.

   Preserve the source's logical relationships without expanding them into every possible qualifying combination. Do not turn recommendations into mandatory requirements. In the supplied policy, strongly recommended counseling must not become an invented eligibility gate.

   The Policy owns its policy citation catalog. Each citation contains an ID, immutable document ID, location, and exact excerpt. Summary links use Markdown targets such as `[P1](#policy:CITATION_ID)` and must resolve within this catalog; case-evidence links are not allowed in the generic summary. Include passages cited only by the summary in the catalog and source-document relations. Root citations establish policy identity, version, and scope. Condition citations identify the relevant clauses and definitions. Group citations identify language establishing relationships such as "at least one." Root-only citations are insufficient, and citations need not be repeated mechanically at every ancestor.

6. PolicyPaths and case evidence

   A PolicyPath is an independently sufficient affirmative argument that the case meets the applicable rule. Store an ID, `policyId`, argument summary, and an array of supported blocks. Each block contains a `conditionId`, a case-specific statement, and evidence citation IDs.

   Display each PolicyPath below the policy explanation under Summary, or Summary 1, Summary 2, and so on when there are multiple paths. Each path's summary introduces its case-specific proof. Render each entire block statement and its evidence citations together in one numbered, bordered block. Number blocks from one within each path. A statement can contain a bold topic sentence followed by explanatory paragraphs; those remain Markdown within the same `statement`, without separate stored heading or explanation fields.

   Every path must satisfy shared requirements and relevant exclusions alongside its chosen alternative. Missing, conflicting, or ambiguous evidence cannot be treated as establishing a condition. Return only materially distinct arguments worth using in the appeal; do not enumerate combinations or duplicate a path because several documents support it.

   Paths reference the immutable Policy's condition IDs. The Run owns a separate case-evidence citation catalog, using the same document ID, location, and exact-excerpt structure. Policy citation IDs resolve through the Policy; case-evidence IDs resolve through the Run. The two catalogs have separate namespaces.

   Order paths strongest first. The drafting prompt determines whether to use one central argument or include additional independently valid arguments. For the supplied panel claim, the supported main argument is the primary tumor plus triple-negative subtype. The BRCA1/BRCA2 age-65 rule cannot become an independent argument for the billed multigene panel.

   An empty path array is valid for an information request or an explicitly requested appeal that acknowledges unresolved evidence. An information request stores an unclear assessment and the user-facing request in `Run.message`; an appeal has a null message. Failure to establish one route does not prove that all alternatives fail. If no applicable Policy can be identified, allow an unclear result with no Policy reference and no paths rather than inventing a Policy.

   Do not also store a duplicate findings collection, criteria array, question table, or review-record table. Explain material uncertainties in the information-request message, or in the letter when the reviewer chooses Create Appeal Anyway. Additional evidence enters the case through uploaded source documents.

7. Manual analysis and reanalysis

   Analyze and Reanalyze are explicit user actions. Uploads, autosaves, database inserts, and opening a case never start model generation. There is no ingestion-time AI extraction service or separate model call to decide whether new evidence matters.

   Requests run independently of the selected case in a transient browser task store. Switching cases or review panels does not cancel them. A case's inputs stay read-only during its analysis; other cases remain editable. Bottom-right notifications report start, completion, failure, or cancellation, including elapsed time when the request stops. Dismissal only hides a notice; completion surfaces a new notice. Clicking a notice flushes current edits and loads the originating case's analysis. Completion never changes the selected case or review panel. Execution state is not added to the persisted Run model.

   One bounded model/tool operation produces either an appeal or an information request, plus the Policy if needed. OpenAI receives an object with a shared `policy` field and an `outcome` that follows exactly one of two strict schemas:

   - `appeal`: `type`, supported `policyPaths`, and a nonempty `letter`. During normal analysis, at least one independently sufficient PolicyPath must support the determination to submit an appeal. There is no separate overall appeal summary.
   - `information_request`: `type` and a cited, user-facing `message`. This schema has no letter, PolicyPaths, or assessment enum. The model explains what prevents a determination and what information it needs. Missing evidence, contradictory records, and other uncertainties are prose, with no hard-coded reason categories.

   The application derives the persisted Run's assessment from the chosen outcome and its supported paths. A normal appeal maps to `supported` and a null `Run.message`; an information request maps to `unclear`, empty paths, a null letter, and its request text in `Run.message`. Do not let the provider emit contradictory combinations such as an information request with a provisional letter or a separate `not_supported` assessment that still generates an appeal. Existing historical assessments remain readable.

   The middle panel displays the request centrally with a **Create Appeal Anyway** button. The request is automatically retained as a history output. Its action is available only while it remains the case's latest current output, including when viewing that current request through history. Older requests show the same text and a disabled action. Requests have no letter editor, approval, manual letter archive, letter download, or restore-as-letter action.

   **Create Appeal Anyway** starts another explicit background operation and creates a new Run and appeal history output. The server verifies the originating request is still current. This explicit override restricts the provider output to the appeal schema and permits an empty PolicyPath array. The model receives that request separately from previous-letter editing context and drafts an honest appeal using the available evidence, acknowledging unresolved gaps. The application records `unclear` when no complete PolicyPath is established; the override does not establish an unsupported argument. The original request stays unchanged in history. Additional evidence can instead be uploaded and assessed with the normal Reanalyze action.

   `readAllDocuments` returns the full original documents in the analysis snapshot, including retained sources for the selected Policy, with metadata and citation anchors. `searchCaseEvidence` and `readSourcePassage` support narrower reads using local lexical matching without an embedding service or vector database. Their results include neighboring passages from the same document, with their own citation anchors. The model can follow those source IDs to read farther when context matters.

   Before reanalysis, flush autosave and preserve changed working text as an archive if it is not already captured. Reference that exact ArchivedVersion as input. The model should maintain the author's wording where the facts and policy reasoning remain valid. The previous draft is editing context, not clinical or policy evidence.

   On success, create the new Run and its appeal or information-request history version, then replace the current output. On failure, preserve the current output and create no incomplete Run or empty generated version. Revision checks must prevent a delayed save or completed analysis from silently overwriting newer edits from another request.

8. Autosave and archives

   Autosave dirty working text every second. This updates the same Draft; it does not create history per edit, autosave, or streamed token. Show saving, saved, and failed-save feedback, and retain unsaved edits when a save fails.

   The user action is named **Archive version**. It flushes pending edits and stores one immutable checkpoint. Successful analysis also retains its original generated letter. The **Download letter** icon exports the displayed letter with cited source excerpts as footnotes. Existing approval metadata remains available in history; the toolbar has no approval action.

   The history panel lists generated appeals, information requests, explicitly archived letters, and approved versions using deterministic event labels. Opening an entry shows its exact saved output. Restoring an appeal version creates a new working copy without changing the archived text or redirecting old citations to newer sources. Information requests remain read-only historical outputs.

   History names are nullable metadata; changing a name never changes the saved letter or citations. Deleting an entry removes it from the list. Its row can remain hidden while it is the working draft's exact approval or an input retained by another case. Otherwise deletion releases optional input-letter and previous-run lineage, then removes unreferenced Runs, Policies, and inactive Documents within the case. A remaining history entry, working draft, current analysis, or reference from another case keeps its data. Unclear runs retain the immediate previous Policy context needed for approval. After restoring an older draft, deleting the last history entry for a later analysis moves stale case pointers to the restored draft before collection. Source replacement lineage alone does not retain unused originals; surviving citations retain their exact documents through Run and Policy relations.

   Each archive resolves case-evidence citations through its original Run and policy citations through that Run's original Policy. Archives copy letter text and checkpoint metadata, not the Policy, source documents, or full Run. Repetition of draft wording is intentional; do not add text-diff reconstruction initially.

9. Validation and verification

   Validate TypeScript-shaped model output at runtime before saving. Check unique IDs, PolicyPath references, the completeness of selected `all`/`any` branches, citation targets, and exact excerpts. Newly created Policies need a nonempty summary with at least one valid policy citation. Structural validity does not establish that the prose agrees with the rule tree or that a policy interpretation or clinical conclusion is correct; present the relevant sources for human review.

   Verify the supplied case, missing and conflicting evidence, document renaming and recombination, and honest empty-path results. Missing-information results must contain no letter, show an actionable request in the middle panel, and retain that request in history. Verify that only the current request can create an appeal anyway, that this creates a separate history output, and that unresolved evidence remains acknowledged. Check that reanalysis reuses an unchanged Policy, source replacements preserve old citations, and policy replacements create a new Policy while retaining old references.

   Verify one-second autosave, save ordering, archive capture, preservation of prior wording, manual-only analysis, failure recovery, and downloads of current and archived letters. Use HTTP fixtures for isolated UI failures and preserve existing chat behavior. Apply additive migrations without resetting the shared database.
