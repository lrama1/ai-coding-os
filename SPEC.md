

# **AI Coding OS — VSCode Extension Specification**

## **1. Overview**

The **AI Coding OS** is a VSCode extension that provides multi‑agent AI coding assistance with:

- Full‑workspace indexing  
- Per‑project context selection  
- Multi‑agent orchestration  
- Per‑agent LLM selection  
- Copilot integration (if available)  
- Environment variable API key detection  
- Repo‑wide memory  
- Semantic navigation  
- Safe autonomous refactoring  
- Task graph execution  
- Guardrails + diff approval  
- Continuous learning of user style  

The extension behaves like an **AI operating system inside VSCode**, coordinating agents, models, context, and safety.

---

## **2. Core Principles**

1. **Index everything by default**  
   Entire workspace is indexed automatically and incrementally.

2. **Prompt‑time context selection**  
   User chooses which project(s) supply context for each prompt.

3. **Per‑agent model selection**  
   Each agent can use a different LLM; defaults are provided.

4. **Safe autonomy**  
   All code edits require diff approval; guardrails enforce boundaries.

5. **Multi‑agent orchestration**  
   Architect → Refactor → Test → Debugger → Style agents collaborate.

6. **Zero re‑indexing on context change**  
   Context selection binds precomputed ProjectIndex shards.

---

## **3. Architecture Overview**

```
+--------------------------------------------------------------+
|                        VSCode Extension                      |
+--------------------------------------------------------------+
| Commands | Webviews | Settings | SecretStorage | Env Scanner |
+--------------------------------------------------------------+
|                    Orchestration Core                        |
|  AgentHost | TaskGraph | ModelRouter | ToolRouter | Guardrails |
+--------------------------------------------------------------+
|                        Repo Intelligence                     |
| IndexManager | ProjectIndex | AST | Symbols | Graphs | Embeddings |
+--------------------------------------------------------------+
|                        LLM Providers                         |
| Copilot | OpenAI | Anthropic | Cohere | Local Models | Others |
+--------------------------------------------------------------+
```

---

## **4. Agents**

### **4.1 Agent List**
- **Auto / Team Lead** — default coordinator; plans, delegates, integrates, and verifies
- **Architect** — read-only architecture and implementation planning
- **Software Engineer** — feature implementation and greenfield project creation
- **Debugger** — reproduction, root cause analysis, and focused repair strategy
- **QA Engineer** — test authoring and runtime verification
- **Code Reviewer** — independent read-only correctness and maintainability review

Public roles dispatch stable internal workers: planner (`architect`), implementer
(`refactor`), test author (`test`), debugger, style reviewer, inline editor,
explorer (`navigation`), scaffolder, verifier, and reviewer. Existing worker IDs
remain persisted for compatibility.

### **4.2 Dynamic Scoped Workers**

Task graph nodes represent runtime worker instances, not only worker classes.
Full-stack work can create separate frontend and backend Software Engineer
instances after a shared API/schema contract is established. Each instance has
a unique ID, domain, role owner, read scopes, and write scopes. Parallel write
workers must have non-overlapping scopes; shared files belong to a serialized
integration node.

### **4.3 AgentConfig**
```ts
interface AgentConfig {
  id: string;
  displayName: string;
  modelConfig: ModelConfig;
  tools: string[];
  memoryScopes: string[];
  visibility: string[]; // project names
  maxImpactFiles?: number;
}
```

---

## **5. Model Configuration & Routing**

### **5.1 ModelConfig**
```ts
interface ModelConfig {
  provider: "openai" | "anthropic" | "cohere" | "local" | "copilot";
  modelId: string;
  temperature: number;
  maxTokens: number;
  fallbackModelId?: string;
  costTier?: "cheap" | "balanced" | "expensive";
}
```

### **5.2 Resolution Order**
1. Per‑prompt override  
2. Workspace agent default  
3. User global default  
4. Copilot (if enabled)  
5. Environment variable API keys  
6. SecretStorage  
7. Prompt user to add key  

### **5.3 Environment Variable Detection**
Scan for:

- `OPENAI_API_KEY`  
- `AZURE_OPENAI_KEY`  
- `ANTHROPIC_API_KEY`  
- `COHERE_API_KEY`  
- `HUGGINGFACE_API_KEY`  
- `AI21_API_KEY`  
- `MISTRAL_API_KEY`  
- `REPLICATE_API_TOKEN`  

---

## **6. Indexing System**

### **6.1 What Gets Indexed**
- File metadata  
- AST nodes  
- Semantic chunks  
- Symbol tables  
- Call graphs  
- Dependency graphs  
- Subsystem maps  
- Embeddings  
- Risk scores  
- Test coverage metadata  

### **6.2 ProjectIndex Structure**
```
.ai-coding/indexes/
  backend/
    ast/
    symbols.sqlite
    embeddings/
    graph.sqlite
    metadata.json
  frontend/
  infra/
```

### **6.3 Incremental Indexing Rules**
- **Typing:** debounce 300–500 ms  
- **File create/delete:** immediate  
- **Batch changes (git pull):** debounce 1000 ms  
- **Priority:** source > config > docs > ignored folders  

### **6.4 IndexManager API**
```ts
interface IndexManager {
  getProjectIndex(project: string): ProjectIndex;
  refreshFile(filePath: string): Promise<void>;
  onFileChange(filePath: string, changeType: "create"|"modify"|"delete"): void;
}
```

### **6.5 ProjectIndex API**
```ts
interface ProjectIndex {
  searchEmbeddings(query: string, topK: number): Promise<SearchResult[]>;
  getAST(filePath: string): ASTNode;
  getCallGraph(subsystem?: string): CallGraph;
  listFiles(): string[];
}
```

---

## **7. Context Selection**

### **7.1 Default Behavior**
- Entire workspace is indexed  
- Entire workspace is used as context  

### **7.2 Override Behavior**
User selects context via:

- Main Prompt UI  
- Context Picker  
- Context Manager panel  

### **7.3 Enforcement**
ToolRouter blocks access to files outside selected context.

```ts
if (!contextManager.isVisible(agentId, filePath)) {
  throw new Error("Agent attempted to access restricted context");
}
```

---

## **8. Task Graph Execution**

### **8.1 TaskGraphNode**
```ts
interface TaskGraphNode {
  id: string;
  type: string;
  agentId: WorkerAgentId;
  instanceId: string;
  roleId: CatalogAgentId;
  domain: AgentDomain;
  displayName: string;
  readScopes: string[];
  writeScopes: string[];
  inputs: any;
  outputs?: any;
  status: "pending"|"running"|"done"|"failed";
  logs: string[];
}
```

### **8.2 Execution Flow**
1. Auto / Team Lead builds and validates the internal worker graph
2. Shared contracts and file ownership are established
3. Planner schedules independent scoped workers in parallel
4. Integration, QA, review, and verifier nodes run in dependency order
5. Guardrails validate worker scopes and combined diffs
6. User approves changes and a rollback snapshot is created

---

## **9. Guardrails & Safety**

### **9.1 Guardrail Checks**
- Max files changed  
- Subsystem boundaries  
- Test coverage requirements  
- Risk scoring  
- Diff approval required  

### **9.2 Rollback Manager**
- Snapshot before apply  
- Undo agent session  

---

## **10. Semantic Navigation**

### **10.1 Capabilities**
- “Explain this subsystem”  
- “Trace this variable”  
- “Find all code violating rule X”  
- “Show where this bug originates”  

### **10.2 NavigationAgent API**
```ts
interface NavigationAgent {
  explainSubsystem(name: string): Promise<string>;
  traceSymbol(symbol: string): Promise<TraceResult>;
  searchSemantic(query: string): Promise<SearchResult[]>;
}
```

---

## **11. UI Specification**

### **11.1 Main Prompt Panel**
- Multi-line prompt editor  
- Context selector  
- Agent selector  
- Model selector  
- Advanced options  
- Index preview  
- History & templates
- A run-scoped Flow Graph is created and opened for every executed prompt,
  including questions and direct single-agent work
- Each conversation header can reopen the retained Flow Graph for that run

### **11.2 Context Picker**
- Workspace tree  
- Multi-select  
- Depth selector  
- Agent visibility matrix  
- Save profile  

### **11.3 Agent Config Panel**
- Default model per agent  
- Temperature  
- Max tokens  
- Tools  
- Visibility  
- Memory scopes  

### **11.4 Key Management UI**
- Detected keys  
- Validate  
- Use for agent  
- Store securely  
- Remove  

---

## **12. Security Specification**

### **12.1 SecretStorage**
- All keys stored encrypted  
- No plaintext storage  

### **12.2 Environment Scanning**
- Requires explicit user consent  
- Minimal non-destructive validation  

### **12.3 Copilot Integration**
- Use Copilot only via documented APIs  
- Never extract secrets from other extensions  

### **12.4 Audit Logging**
- Log model used  
- Log agent actions  
- Log context selection  
- Log diffs applied  

---

## **13. Acceptance Criteria**

### **13.1 Indexing**
- Workspace indexed within 3 seconds for <500 files  
- Incremental updates <200 ms  
- No re-indexing on context change  

### **13.2 Context Selection**
- Agents cannot access files outside selected context  
- Context profiles load instantly  

### **13.3 Model Routing**
- Correct model chosen based on resolution order  
- Fallback used when primary fails  

### **13.4 Guardrails**
- All diffs require approval  
- Rollback works reliably  

### **13.5 Multi-Agent Execution**
- Architect produces valid task graph  
- Refactor/Test/Debugger execute nodes correctly  

### **13.6 Semantic Navigation**
- Queries return relevant results  
- Explanations reference correct files  

---

## **14. Implementation Roadmap**

### **Phase 1 — Indexing**
- IndexManager  
- ProjectIndex  
- Incremental updates  

### **Phase 2 — Context Manager**
- Context Picker  
- Visibility matrix  
- Profiles  

### **Phase 3 — Agents**
- Architect  
- Refactor  
- Test  
- Debugger  
- Style  
- Navigation  

### **Phase 4 — Model Router**
- Defaults  
- Overrides  
- Copilot integration  
- Env key detection  

### **Phase 5 — Guardrails**
- Diff simulator  
- Rollback  
- Risk scoring  

### **Phase 6 — UI**
- Main Prompt  
- Agent Config  
- Key Management  
- Task Graph  

---

## **15. Example `.ai-coding/agents/refactor.json`**

```json
{
  "model": "deepseek-coder-v2",
  "temperature": 0.1,
  "maxTokens": 8000,
  "fallback": "qwen-coder-7b",
  "visibility": ["backend"],
  "memoryScopes": ["repoMemory", "styleMemory"]
}
```

---

## **16. Example Context Profile**

```json
{
  "included": ["backend/src", "backend/services"],
  "excluded": ["backend/experimental"],
  "agentVisibility": {
    "ArchitectAgent": ["backend"],
    "RefactorAgent": ["backend"],
    "TestAgent": ["backend"],
    "DebuggerAgent": ["backend"]
  }
}
```

---

## **17. Example Prompt Flow**

1. User writes prompt  
2. User selects context  
3. IndexManager loads ProjectIndex shards  
4. ModelRouter resolves models  
5. Architect builds task graph  
6. Agents execute nodes  
7. Guardrails validate diffs  
8. User approves  
9. Changes applied  
10. Repo memory updated  

