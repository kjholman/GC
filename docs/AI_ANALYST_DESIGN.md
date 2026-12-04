# AI analyst: architecture and design

GAIA calls Anthropic's Claude models through the Messages API. The models are Anthropic's; GAIA does not host, own or train them. Every request is standalone: the model sees only what GAIA sends with that request and keeps nothing afterwards. Everything firm-specific lives in GAIA's own database and is added to each request as written context.

## Models

| Step | Model | Why |
|---|---|---|
| Memo, correction and fact-check | Claude Opus 5.5 (`ANTHROPIC_MODEL`) | Judgement: scientific critique, financial reasoning, decision rules. Native PDF and vision input, so every slide is seen as an image plus its text. 1M-token context. |
| Reading the materials, web research, competitor table, knowledge extraction, feedback lessons, JSON repair | Claude Sonnet 5.5 (`ANTHROPIC_FAST_MODEL`) | Mechanical work at a lower price |

Configuration (`.env`):
- `ANTHROPIC_MODEL`, `ANTHROPIC_FAST_MODEL`: the two models.
- `ANALYSIS_EFFORT`: reasoning effort for the memo (`low` to `max`, default `medium`). Other steps set their own effort.
- `ENABLE_WEB_RESEARCH`: turns the web research and competitor sweep on or off.
- `WEB_RESEARCH_BLOCKED_DOMAINS`: comma-separated sites the web research never uses. Unset, a default list of user-generated and low-quality sites applies (see "Web research: limits and source quality"); set it to an empty string to block nothing.
- `REGISTRY_LOOKUPS`: `false` switches off the direct ClinicalTrials.gov, openFDA and PubMed lookups (default on).
- `VOYAGE_API_KEY`, `EMBEDDING_MODEL` (default `voyage-3.5`), `VOYAGE_BASE_URL`: optional embeddings for precedent retrieval (see "Retrieval"). Off unless the key is set.
- `BATCH_POLL_MS`: how often a batch accuracy test checks for results (default 60000).

Model IDs must be pinned versions. GAIA warns on the Training Studio if a model ID contains "latest" or "preview", because a model that changes underneath the firm invalidates every accuracy test.

## Request settings (`src/lib/ai/client.ts`)

- `POST /v1/messages`, always streamed, through the official TypeScript SDK (`@anthropic-ai/sdk`). 20-minute timeout per call, up to 3 automatic retries.
- Adaptive extended thinking on every call; effort set per step.
- Smaller steps use strict structured output (`output_config.format`, built from the Zod schemas in `src/lib/ai/schema.ts`). The memo schema is too large for strict mode, so the memo is requested as JSON, parsed leniently, validated against the schema, and repaired by a low-effort Sonnet call if malformed.
- Server-side refusal fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`): if a safety classifier declines a request, Anthropic re-runs it on its recommended fallback model within the same call.
- Every string the model returns passes through the house-style sanitiser (`src/lib/ai/style.ts`).
- **Message Batches** (accuracy tests only, optional). The same structured requests go through `POST /v1/messages/batches` at half price, with results within 24 hours. Batch requests use the same constrained output format, are parsed and repaired the same way, and are billed at the batch rate in the cost reports. They cannot use the server-side fallback, so a refused request is recorded as an error on that deal.

## Pipeline (`src/lib/ai/analyst.ts`)

1. **Prepare the files** (`src/lib/ai/files.ts`, `src/lib/ai/extract.ts`, `src/lib/ai/officepdf.ts`). PowerPoint and Word files are converted to PDF on the server with LibreOffice, so the model sees every slide and page as an image (pictures, diagrams, plots pasted as images, layout) as well as its text; the extracted text below is sent with it. Conversions run in a temporary folder that is deleted afterwards, at most two at once and two minutes each, and are cached by content. Without LibreOffice (or with `OFFICE_TO_PDF=false`) the files are read as text only. Word, PowerPoint and Excel also become text on the server, keeping their structure: Word and PowerPoint tables become Markdown tables in document order; PowerPoint charts are read from their embedded chart data (chart type, title, each series with its categories and values), so the numbers behind a chart are not lost; speaker notes are kept; spreadsheets become one table per sheet with row numbers and column letters, cell values formatted as shown (percentages, currency), formulas next to their results, merged ranges listed and hidden sheets marked, and sheets over 1,500 rows summarised. PDFs and images are sent inline until a request's files reach 12 MB; beyond that they go through Anthropic's Files API with a 24-hour expiry and are deleted when the analysis finishes. PDFs over 600 pages are read as text. The document budget is about 650,000 tokens; lower-priority files are read as text or excerpted first, and the memo says which files were not read in full.
2. **Profile and dossier** (Sonnet, effort low). Company name, sector, modality, indication, tags, website, and a 600 to 1,500 word factual dossier listing every person, patent number, data claim and market figure the materials give, so the research passes can check them without seeing the files. Stored on the deal and reused until the set of files changes.
3. **Precedents** (`src/lib/training/retrieval.ts`, no model call). The most similar past Genesys decisions (from the Training Studio archive and from deals decided on this platform) and partner-endorsed example memos, each with a readable reason for the match. See "Retrieval".
4. **Registry lookups** (`src/lib/ai/registry.ts`, no model call). Code queries ClinicalTrials.gov (the company's own trials, and active industry trials in its indication), openFDA (approved drug labels for the indication, or 510(k) clearances for devices) and PubMed (papers naming the company, recent reviews of the indication). Only the company name, indication and modality are sent. Each item carries its registry URL; the block is given to the research passes to build on and to the memo and fact-check as a primary source. Each lookup is capped at 15 seconds and a registry that fails is named and skipped; the analysis carries on with web research. Results are reused for 30 days.
5. **Research plan** (Opus, the memo's effort, only when new research runs). Research passes see the dossier, not the files, so before they start the main model reads the full materials (with the same instructions and firm context as the memo) and writes the 6 to 12 questions whose answers would most change the call: specific, checkable questions, each with why it matters, the research area that should answer it and what would settle it. Each pass gets the questions for its area (the competitor sweep also gets the market ones) and answers them before anything else; the memo gets them all and says what was found on each. The questions go to outside searches, so they are written about the company and its field only: any that mention the firm, its terms or its criteria are dropped in code. The request starts with exactly the same bytes as the memo's, so it writes the documents to the one-hour cache and the memo reads them from it: the plan costs little more than its own answer. It is saved, and reused for the same documents and note.
6. **Web research** (Sonnet, effort high, in parallel). Five passes, each given the dossier rather than the files: science and regulatory; founders and management (public professional information only); intellectual property; market and epidemiology; company track record. Each pass starts from the plan's questions for its area, adds the others an investment committee would need answered within its scope, then works through them, reading primary sources in full rather than relying on search snippets, following leads and cross-checking decisive points. A second round in the same conversation (so everything read so far stays in view) goes after what the first left open: unanswered questions, points resting on one source, a snippet or the company's own word. See "Web research: limits and source quality".
7. **Competitor sweep** (Sonnet, with the dossier). Up to 20 searches and 12 page reads, plus a second round on gaps, covering companies doing the same thing, their funding rounds, investors and outcomes, then a strict extraction into a table. Companies whose sources are not in the research notes are dropped. Research and the sweep are stored on the deal and reused on later versions for up to 30 days.
8. **Memo** (Opus, effort `ANALYSIS_EFFORT`, up to 64,000 output tokens). The full memo plus an evidence ledger tying each claim to a source. Each scorecard score carries a confidence (high, medium or low) and the evidence IDs it rests on. The memo is written in the order a careful analyst reasons, because a model writes its answer in order and commits to what it has written: the evidence ledger first, then the analysis of each area, then the scorecard and overall score, and only then the recommendation, conviction, reasons, red flags, highlights and executive summary. A recommendation written first would be justified afterwards; written last, it follows from the evidence. The deal page shows the sections in reading order, whatever order they were written in.
9. **Follow-up checks** (Sonnet, `src/lib/ai/followup.ts`). The first research round runs before the memo, so it cannot know which facts the decision will hinge on. Once the draft exists, code picks up to 8 claims it rests on but could not confirm (company claims and items needing verification, weighted by whether a score, especially Science and Fit, or a red flag depends on them) and runs one focused search round on them (about two searches per claim plus two, at most 18, and up to 10 page reads; a snippet alone cannot confirm or contradict a claim). Code then checks each result: the URL and a verbatim quote must appear in the notes, and the company's own site cannot confirm its own claim. Confirmed claims are marked verified in the evidence ledger with their source; contradicted claims become serious issues, so the memo is corrected before anyone reads it; the rest stay open. The notes become a research source for the fact-check.
10. **Fact-check and correction** (`src/lib/ai/verify.ts`, `src/lib/ai/pagecheck.ts`). First, the server fetches every web page the evidence ledger quotes (up to 40) and checks that the quote is actually on the page; the research notes are written by the model, so matching against them alone proves only consistency. A quote not on its page is reported (serious if a score rests on a claim marked verified) and the claim is downgraded to needing verification; pages that cannot be read (paywalls, sites that block automated reading, pages drawn by script) are counted, never held against the memo. Follow-up confirmations and contradictions are checked against their pages the same way before they are applied. Then code-level checks and an independent Opus review, which also checks the memo against the firm's mandate, screening bar and investment principles. Serious issues trigger one targeted correction and a second check: the model is given the checked draft and the issues and returns only the sections it changes (each complete, plus every section that follows from a fix: scores, the overall score, the recommendation, reasons, the founder email, and every section citing an evidence entry it removed). Code puts those sections in place of the originals, so text that passed the check is kept exactly, and the correction costs about a third of a full rewrite. The log names the sections changed. Page fetches go only to public http(s) addresses on the standard ports, re-checked after each redirect, capped at 5 MB and 12 seconds; `PAGE_CHECKS=false` switches them off.
11. **Second assessment** (`src/lib/ai/second.ts`, Opus). When the call is close (overall score within 5 points of 40, 60 or 75; Science 4 to 7 or Fit 6 to 7; low conviction; or a request for information), or when it rests on weak or contested evidence (Science or Fit resting on thin evidence, or stated with more confidence than its evidence allows; a claim the draft relied on contradicted by follow-up research; a quote behind a score not on its cited page; serious points left after the correction; or the fact-checker finding the recommendation does not follow from the verified evidence), a separate assessment is made from the same materials, research and firm context without seeing the memo. If the recommendation differs or the scores are 12 or more points apart, the deal page says so and a partner decision is added to the open gaps. Both views are shown side by side.
12. **Quality checks in code.** Source quality (share of web sources that are primary or established, research areas resting only on weak sources, key claims sourced only to weak sites) and the evidence behind each score (strong, moderate or thin; a high-confidence score on thin evidence is flagged) are computed and stored. Weak spots become open gaps for the team.
13. **Human sign-off.** A partner reviews and signs off. The founder email stays locked until they do.
14. **Later versions.** New materials, or a re-run with a reason, create a new version that sees every document received and a digest of the previous memo, and records what changed.

## Context management: what the model receives

Each request carries only what that step needs. What is tailored to the deal is chosen by relevance, using the same similarity scoring as precedent retrieval (sector, modality, indication and themes, with synonyms).

| Part of the context | What is sent | How it is kept lean |
|---|---|---|
| Fixed instructions | Analyst profile, methodology, scoring rubric, decision rules | Same for every analysis; cached for 1 hour |
| Deal files | The uploaded materials | About 650,000 tokens at most, with lower-priority files read as text or excerpted first |
| Company dossier | 500 to 900 words extracted once from the files | The research passes and competitor sweep get this instead of the files |
| Firm rules | Firm settings, investment principles, funding stages | Always in full: short, and they apply to every deal |
| Portfolio | The 10 companies most similar to the deal in full; every other company by name, sector and outcome | Portfolio fit and conflict checks still see the whole portfolio |
| Partner feedback | Up to 20 lessons: the 12 most relevant (lessons for all deals count as relevant) plus the most recent | Firm-wide patterns stay visible without every review |
| Past decisions on the platform | Up to 20: the 12 most similar deals plus the most recent | Keeps scoring consistent with similar deals |
| Precedents and example memos | The closest matches from the Training Studio | Chosen by similarity |
| Earlier versions (re-runs and follow-ups) | A digest of the last memo: verdict, conviction, scores, reasons, red flags, risks, founder requests, open gaps, valuation view; plus the team's feedback on earlier versions | The previous memo is no longer sent in full; the new memo is rewritten from the documents |
| Firm documents | A summary of each uploaded strategy, fund and portfolio document, plus passages quoted word for word: the parts most relevant to this deal (matched on its profile and dossier) and to the firm's strategy and criteria, about 10,000 tokens (`src/lib/knowledge/passages.ts`) | Passages are cut first, then summaries are trimmed, if the firm context passes about 40,000 tokens. Selection is deterministic, so the same deal always gets the same passages |

The firm context is built by `buildFirmContext()` with the deal's profile as its focus. The memo, the fact-check, any correction and the second assessment all receive it: the fact-check checks the memo against the firm's mandate, screening bar and principles as well as the sources. The research passes receive a short version: the mandate, the screening bar and the investment principles, so they look into what would satisfy or fail them, but never the cheque size, ownership, reserves or return hurdle, and they are told never to put the firm or its criteria into a search. Without a focus (the Firm settings page, accuracy tests) it includes everything, subject to the same size budget.

**Prompt caching.** A cache write costs more than ordinary input (1.25x for 5 minutes, 2x for 1 hour) and a cache read 5% of it on Opus 5.5. A cached prefix is only read again by a request on the same model, with the same effort, thinking setting and output mode. GAIA caches where a prefix is read again:
- **One shared prefix per analysis.** The memo, the fact-check (and its re-check), any correction and the second assessment all start with exactly the same bytes: the analyst instructions, the firm context and the deal's files. The memo writes them to the 1-hour cache; every later call reads them at 5% of the price. They all run in JSON mode (a strict output format would start the cache over) and the fact-check runs at the memo's effort. The fact-check is always run, so this pays for itself in every analysis and saves most on large decks and on deals that need a correction or a second assessment. If `ANALYSIS_EFFORT` is set above the fact-check's (medium), the documents are not cached, because the fact-check could not share them.
- Web research turns, with automatic caching: each search or page read inside a research request re-reads everything before it, so the growing conversation is cached as it goes. The second round in each area starts with the same request (a cache read) and gets the first round's notes and the list of pages read, not the pages themselves; any page can be opened again.
- Accuracy tests: the firm context (the same for every replayed deal in a test) and, when a deal is screened more than once, its documents (1 hour). Accuracy tests can run as batches at half price. The "did the model already know this company" answer is reused across tests on the same model.

**Removed files.** When a file is removed from a deal, the deal's dossier and stored research are cleared, earlier versions are not passed on, and a paused analysis drops work saved while the file was there. The next analysis rebuilds everything from the remaining files.

**Measuring.** Every response's usage is written to `AiUsage`: model, step, input tokens, cache-read and cache-write tokens, output tokens and cost. Administration → Costs shows spend per analysis and a "Where the tokens go" table by step (requests, average input and output, share served from cache, cost, share of spend).

## Preventing hallucination

No single safeguard is trusted on its own.

| Layer | What it does |
|---|---|
| Grounding rules in the prompt | Every number, named entity and decision-relevant fact must appear in the evidence ledger, with a source type, a reference (file and page, or a URL from the research), a verbatim quote, and a status: verified, company claim, inference or needs verification. Gaps become information requests, not plausible-sounding filler. |
| Inline citations | Prose carries `[E4]`-style tags, shown in the UI as chips with the claim, source and status. |
| Code-level checks | People profiled must be named in the materials or research. Patent numbers must appear in a source. Market sizing must be arithmetically consistent. Quotes are matched against the document text and the research (exactly, or at least 85% of 6-word runs). URLs must come from the research. Cited Genesys companies must exist in the firm's records. Decision, scores and scenarios must agree with the decision rules. The founder email must not reveal scores or mention AI. |
| Independent fact-check | A separate Opus pass compares every claim and information request against the sources and judges whether the decision follows from the verified evidence. |
| Follow-up checks | The claims the draft's scores and red flags rest on but could not confirm are searched for once more, and confirmed, contradicted or left open by code (see the pipeline). |
| Automatic correction | If serious issues are found, the model is given its own checked draft with the exact corrections required, and returns it with only those points (and what follows from them) changed, so text that passed is not rewritten into new unchecked claims. The corrected memo is checked again. Remaining issues are shown on the memo. |
| Source tiers | Research is told to prefer primary sources (regulators, registries, journals, filings), then established press, and to label anything else as weakly sourced. Code classifies every cited URL by tier, shows the mix on the deal's Research tab, and turns decision-relevant claims resting only on weak sources into open gaps. |
| Evidence behind each score | Code counts the independent sources behind each score. A high-confidence score with thin evidence is flagged on the scorecard and raised as a gap. |
| Human sign-off | The verification report is shown above the memo. A partner signs off, with a note if issues remain, before the founder email can be used. Sign-offs are audit-logged. |

## House writing standard

Memos and founder emails should read as if written by a senior associate at a top-tier life-science fund.
- **The prompt** sets the standard: plain, exact sentences, numbers with units and currency, and a ban on AI-associated phrasing. The prompts contain no em dashes, because models imitate the style they are given.
- **The sanitiser** (`src/lib/ai/style.ts`) removes em and en dashes from every string the model returns.
- **The fact-check flags** banned phrasing that remains.

## How the model becomes Genesys's analyst

Claude is not fine-tuned. Firm-specific expertise comes from context, managed in the Knowledge base and the Training Studio:

1. **Analyst profile.** Modality-specific diligence checklists, phase-transition benchmarks, Canadian reimbursement and funding context, an anchored 1 to 10 rubric for each scorecard dimension, and explicit decision rules.
2. **Firm settings** (Training Studio → Firm settings). Cheque size, ownership target, reserves, return hurdle, mandate, screening bar and correspondence style.
3. **Funding stages** (Training Studio → Funding stages). Cheque, round size, valuation, ownership, evidence and milestones expected at each stage; each deal is benchmarked against its stage.
4. **Investment principles** (Knowledge base). Standing rules every memo applies, with conflicts flagged.
5. **Portfolio** (Knowledge base). Companies, terms, outcomes and lessons, used to judge fit and to recognise follow-on decisions.
6. **Past deals** (Training Studio). Past decisions with rationale, outcome and original decks, retrieved as precedent.
7. **Example memos.** Partner-corrected memos, endorsed as the standard to follow.
8. **Partner feedback.** Reviews of each memo become lessons applied to later analyses; recurring patterns are drafted into suggested principles.
9. **Accuracy tests.** See "Evaluation and operating controls".
10. **Track record.** See "Outcomes loop".
11. **Dataset export** (JSONL), for evaluating or training a separate model later.

The full instructions and the current firm context can be read under Training Studio → Firm settings.

## Web research: limits and source quality

Web research uses Anthropic's server-side web search and web fetch tools (`web_search_20260209`, `web_fetch_20260209`, with dynamic filtering), on the research model. What constrains it:

| Limit | Setting |
|---|---|
| Depth | `RESEARCH_DEPTH=deep` (the default) or `standard` (the earlier, cheaper settings, shown in brackets below) |
| Searches | 14 per research pass (8), plus 7 in its second round; 20 for the competitor sweep (15), plus 10; up to 18 for the follow-up checks (10); 3 for finding a company's website. The company-history pass gets 6 (4) when the company has almost no public record (no registered trials, no papers naming it, preclinical), where more searches find nothing; passes about the field keep their full budget. |
| Pages read in full | 10 per research pass (5), plus 5 in its second round; 12 for the competitor sweep (8), plus 6; up to 10 for the follow-up checks (6); none for the website lookup |
| Method | Each pass plans the questions that matter within its scope, reads primary sources rather than snippets, follows leads, cross-checks decisive points and ends with what it could not answer and why. The second round sees everything the first read. |
| Division of work | Each pass is told what the other passes cover and not to spend searches on it, and that the registry data already lists the company's trials, FDA records and papers |
| Page length | 30,000 tokens per page read (8,000), enough for a full paper, patent or filing; longer pages are cut |
| Thinking | Effort high (medium) on the research model |
| Continuations | A request that reaches the tool loop's own limit (`pause_turn`) is continued, up to 10 times |
| Blocked sites | Never searched or read: quora.com, pinterest.com, facebook.com, instagram.com, tiktok.com, answers.com, scribd.com, coursehero.com, chegg.com, brainly.com, slideshare.net (override with `WEB_RESEARCH_BLOCKED_DOMAINS`) |
| What is sent | The company dossier and the research question, never the uploaded files |
| Founders | Public professional information only |
| Reuse | Research and the competitor sweep are reused on later versions for 30 days |
| Accuracy tests | No web research, because it would reveal what happened after the decision |
| Location | Model processing in the US (`inference_geo: "us"`); Anthropic does not state where the searches themselves run |

What it cannot do: read pages behind a login or paywall (many journal full texts, PitchBook, Crunchbase Pro, BioCentury, Evaluate, Cortellis, GlobalData), read pages that only render in a browser, run code against a database, or see anything not public. Each pass sees the dossier (600 to 1,500 words), not the full files, so a detail the dossier left out is not researched unless the memo later relies on it (the follow-up checks then pick it up). The registry lookups fill the most important gaps with direct primary-source data, and the firm's own subscriptions can be added as uploaded documents.

**What each step contributes.** For every analysis, code records how many distinct sources each research step found, how many of them the final memo cites, and how many are primary or established. Administration → Costs shows this per step next to its cost per analysis and cost per cited source, so a step that rarely contributes can be shortened or merged on evidence.

Source tiers (`src/lib/ai/sources.ts`): tier 1 is regulators, registries, patent offices, journals and PubMed, securities filings and government grant records; tier 2 is established trade and business press and the company's own site; tier 3 is everything else. The Research tab shows the mix and lists claims to confirm from a primary source.

## Retrieval

Precedents are chosen by code, not by the model, so every match comes with a readable reason. A candidate's score combines:
- Label similarity: sector, modality, indication, stage and themes, with synonyms.
- Description similarity: TF-IDF over the deal summaries, with a minimum number of shared distinctive terms, so "NLRP3 inhibitor for heart failure" finds other inflammasome programmes even when the labels differ.
- Meaning (optional): if `VOYAGE_API_KEY` is set, embeddings of each deal's profile and summary are stored (Postgres, one vector per record, refreshed on start-up and after each analysis) and cosine similarity is added. This sends company profiles to a second processor (Voyage AI), so it is off by default.

Candidates are past deals in the Training Studio, deals decided on this platform (with GAIA's own call at the time), portfolio companies and example memos. In accuracy tests only decisions made before the replayed deal are eligible. The retrieval version (`r2`) is part of the configuration (see below).

## Outcomes loop

Partners record each deal's final decision (invested, passed, lost, withdrawn) with a note, and later the company's outcome (for example acquired, IPO, wound down). This closes the loop:
- **Track record** (Training Studio → Track record): GAIA's call against the firm's decision on every decided deal; how often they agree; whether GAIA leans optimistic or pessimistic; and, where outcomes are known, later successes GAIA would have declined and failures it backed.
- **In every analysis:** the firm context includes GAIA's own record, with the decided deals most like this one where its call differed from the firm's or from what happened.
- **As precedents:** decided deals join retrieval automatically.

## Evaluation and operating controls

**Accuracy tests** (Training Studio → Accuracy tests, `src/lib/training/engine.ts`). GAIA re-screens past deals from their original decks, without web research and without any information from after the decision, and compares its calls with what the firm decided. The sample is balanced across invested, passed after diligence and declined. Options:
- **Repeats** (1 to 3 screenings per deal) measure consistency: how often the call flips between runs, and how far the overall and per-dimension scores move. Deals whose call flips or whose score moves 15 points or more are listed.
- **Memo grading** (Opus, effort medium) on the partners' rubric (right call, found the key risk, sound reasoning, specific to this deal, useful for the decision; 1 to 5 each, with anchors). An independent grader scores each replayed memo against the real decision and outcome.
- **Batch processing** at half price.
**Known companies.** Before a test is scored, the same model is asked, with no materials, whether it knows each company and what became of it. A company it can name an outcome for is marked recognised, and the results page reports agreement on recognised and unrecognised companies separately: agreement on companies it did not recognise is the fair figure (`BACKTEST_RECOGNITION=false` skips this). Agreement figures on the results and track record pages carry a 95% range (Wilson interval), which is wide for small samples. The track record also groups decided deals by GAIA's score band (below 40, 40 to 59, 60 to 74, 75 and above) against how often the firm pursued them and how they turned out, to show whether higher scores mean better deals.

Each test reports agreement, AUC (how well the score separates deals the firm pursued from those it declined), bias, per-sector agreement, missed winners, false advances, consistency, rubric grades and actual cost, with changes against the previous test. A running test can be stopped; batch tests survive a restart.

**Grader calibration.** Partners can grade any memo on the same rubric from the deal page. The Training Studio compares the grader's scores with the partners' on the same memos (mean difference, share within one point, correlation per criterion). The grader is shown as trusted once at least 10 memos have been graded by both and at least 80% of scores are within one point. Until then, its grades are indicative.

**Versioning.** Every prompt, the fact-check, the grader, the rubric, the source guidance and the output schemas are hashed into a prompt version (for example `pa80478de`). The prompt version, both model IDs, the effort level and the retrieval version make up the configuration key. Each analysis and each accuracy test stores both. The Training Studio shows the configuration in use and whether an accuracy test has validated it; any change to models, prompts or retrieval is a new configuration that should be tested before it is relied on. A configuration whose agreement is more than 5 points below the previous one is flagged.

## Reliability

- **Background execution.** Analyses run in the same process after the request returns (Next.js `after()`); the deal page polls for progress.
- **Checkpoints.** Each finished stage is saved to `Analysis.checkpoint` the moment it finishes: each research pass, the competitor and follow-up search notes (before they are turned into tables and verdicts), the draft memo, the fact-check, the corrected memo (before it is re-checked) and the second assessment. A resumed or restarted run skips finished work.
- **Stop.** Pressing Stop cuts off the request that is running within about 3 seconds, so a stopped analysis stops spending at once, and keeps what that request had written. Running the analysis again (for the same files and team note) takes over everything the stopped version had done: finished stages are reused and a request that was cut off continues from the text it had written, rather than starting again. Research is redone only when the new version asks for fresh research.
- **Work in progress** (`src/lib/ai/partial.ts`). While a step streams its answer, the text written so far is saved to `checkpoint.partial[step]` every 5 seconds, and cleared when the request ends (kept if it was stopped). If the server stops mid-step, the resumed step sends that text back to the model ("continue from exactly the next character") and joins the continuation on. Claude Opus 5.5 and Sonnet 5.5 don't accept assistant prefill, so the text goes back as context. For steps with a strict output format, the model rewrites the full answer from its own draft. If the joined answer doesn't parse, the model's own output is used, then the JSON repair, so a bad join never costs the analysis.
- **Restart recovery** (`src/instrumentation.ts`). On start-up, every interrupted analysis is resumed immediately, however long ago it began, reusing finished stages and continuing the step that was cut off. One that has already been resumed after 3 restarts is stopped with a message instead (`checkpoint.resumes`), so an analysis that keeps crashing the server cannot loop.
- **Out of credit.** A credit or billing error pauses the analysis instead of failing it; it resumes when credit is back.
- **Server logs** (`src/lib/logs/`). Everything the server writes to its console is also saved to the `AppLog` table: time, level, source (from the `[tag]` at the start of the line), message and, for lines written during an analysis, the analysis. Lines are batched once a second; API keys, bearer tokens and passwords in connection strings are masked before saving; lines are capped at 16,000 characters and deleted after `LOG_RETENTION_DAYS` (default 30). Administrators read them live under Administration → Server logs, or from `GET /api/logs/stream` (Server-Sent Events: the last 200 lines, then each new line; filters `level`, `source`, `q`, `analysis`; reconnects resume from `Last-Event-ID` without gaps) and `GET /api/logs` (JSON history, paged with `before` and `after`).
- **Truncation and refusals** stop the run with a plain message rather than saving a partial memo.

## Data handling at Anthropic

- Anthropic's commercial terms: no training on customer content.
- Inputs and outputs are deleted within 30 days by default (exceptions: Files API storage until deleted, Usage Policy enforcement, legal requirements).
- Files sent through the Files API expire after 24 hours and GAIA deletes them as soon as the analysis finishes.
- The web search version used runs inside Anthropic's code-execution sandbox, whose data is kept up to 30 days.
- **Processing location: United States only** (`src/lib/ai/region.ts`). Every request to the Messages API sets `inference_geo: "us"`, so the model runs only on Anthropic's US infrastructure. Anthropic offers only "us" and "global"; there is no Canadian option. Each response reports where it ran (`usage.inference_geo`), and anything other than "us" stops the work. US-only processing costs 1.1 times the standard rate, which cost reports and estimates include.
- **Storage location.** Files sent through the Files API, and code execution used by web research, follow the Anthropic workspace's "workspace geo", which is set when the workspace is created and is currently always "us". In the Anthropic Console (Settings → Data residency), the workspace behind GAIA's API key should allow only the "us" inference geo and default to it, so that any request without it is refused.
- Web search and web fetch send search queries and fetch public pages on GAIA's behalf; the documents themselves are not sent to search providers. Anthropic's data residency page does not state where those searches run.
- Registry lookups send only the company name, indication and modality to ClinicalTrials.gov, openFDA and PubMed (all US government services).
- Batch accuracy tests: batch results are kept by Anthropic for 29 days. Files uploaded for a batch expire after 48 hours and are deleted when the test finishes.
- Embeddings, if switched on, send each deal's profile and summary (not its documents) to Voyage AI.

## Cost

**Projected cost before every run** (`src/lib/ai/estimate.ts`). A new analysis (first screen, new information or re-run) waits on the deal page with its projected cost and a breakdown by step. It starts only when someone ticks "I understand this analysis is projected to cost about US$X" and presses Run; "Don't run" cancels it at no cost. The projection uses the size of this deal's materials (read the same way the analysis reads them), what can be reused (company profile, web research under 30 days old, competitor sweep), current model prices including the US-only rate, and, once enough analyses have run, the firm's own history: average output per step, research cost, how often the memo needs correcting, and how far past projections were from actual costs. If the materials change before confirming and the projection rises, the person is asked to confirm the new figure. The confirmed projection is saved with the analysis next to its actual cost. Resuming a paused analysis shows the projected cost of the remaining work.

**AI credit limits** (`src/lib/credits/`). The administrator (`ADMIN_EMAIL`) can give each person an allowance in US$, add credit, refill it, take the limit off, or switch a person's AI work off. Spend counts against the person who confirmed or started the work. GAIA checks the allowance before every AI request: analyses pause (with nothing lost) when it runs out and carry on by themselves when credit is added; other AI tasks are refused with a plain message. A request already under way finishes, so the last one can take spending slightly past the allowance. The administrator's own use is never limited. Administration → AI credit limits shows everyone's allowance, use and spending, and a report per person (spending by month, by purpose, recent work, and every change to their allowance).

The actual cost of every analysis is measured, not estimated: see Administration → Costs, including the per-step breakdown. Web search is billed at about US$10 per 1,000 searches. Later versions reuse research less than 30 days old, so they cost less than a first screen.

## Hosting on Azure (planned)

The same pipeline can call Claude through Microsoft Foundry (Hosted on Azure, US Data Zone) instead of Anthropic's API. That needs Anthropic's Foundry client with the app's managed identity, a client-side refusal fallback (server-side fallback is not offered there), the basic web search and fetch tool versions, and large files sent as text (the Files API is not offered there). See the Azure deployment walkthrough.
