// Standalone structural subset of Cindy model-providers; only used by copied routing helpers.
export type AgentKind='claude-code'|'codex'|'pi';
export interface Provider {id:string;auth:{method:string;oauth?:{tokenUrl?:string}};routing:Partial<Record<AgentKind,{upstream:string;disabled?:boolean}>>}
export interface ProviderView extends Provider {kimiUsageAgents?:AgentKind[];opencodeGoUsageAgents?:AgentKind[]}
