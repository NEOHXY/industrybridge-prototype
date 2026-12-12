// IndustryBridge · MCP server ib-research (T1.4, #13). Tools: supabase/functions/_shared/mcp/tools.ts.
// Streamable HTTP: POST JSON-RPC to /functions/v1/ib-research (send a user JWT as Authorization to read as that user).
// Deployed without the gateway JWT check (supabase/config.toml): visitors call it with the publishable key.
import { serveMcp } from '../_shared/mcp/http.ts';
import { IB_RESEARCH } from '../_shared/mcp/tools.ts';

serveMcp(IB_RESEARCH);
