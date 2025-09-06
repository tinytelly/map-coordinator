import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { 
  CallToolRequestSchema, 
  ListToolsRequestSchema 
} from '@modelcontextprotocol/sdk/types.js';
import { spawn } from 'child_process';

interface LogEntry {
  timestamp: string;
  message: string;
  logStream?: string;
  eventId?: string;
}

interface MCPResponse {
  content: Array<{
    type: string;
    text: string;
  }>;
}

class MCPCoordinatorServer {
  private server: Server;

  constructor() {
    this.server = new Server({
      name: 'mcp-coordinator-server',
      version: '1.0.0',
      capabilities: { tools: {} }
    });

    this.setupToolHandlers();
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'analyze_logs_with_time',
          description: 'Coordinate between CloudWatch MCP and Time MCP to analyze log timestamps',
          inputSchema: {
            type: 'object',
            properties: {
              logGroupName: {
                type: 'string',
                description: 'CloudWatch log group name'
              },
              logStreamName: {
                type: 'string',
                description: 'Optional specific log stream name'
              },
              startTime: {
                type: 'string',
                description: 'Start time for log query (ISO format or relative like "1 hour ago")'
              },
              endTime: {
                type: 'string',
                description: 'End time for log query (optional)',
                default: 'now'
              },
              filterPattern: {
                type: 'string',
                description: 'CloudWatch Logs filter pattern (optional)',
                default: ''
              },
              maxResults: {
                type: 'number',
                description: 'Maximum number of log events to return',
                default: 50
              },
              timezone: {
                type: 'string',
                description: 'Timezone for time comparison',
                default: 'UTC'
              },
              recentThreshold: {
                type: 'string',
                description: 'Consider logs recent if within this timeframe (e.g., "5m", "1h")',
                default: '15m'
              }
            },
            required: ['logGroupName', 'startTime']
          }
        },
        {
          name: 'get_time_and_logs',
          description: 'Get current time and recent CloudWatch logs separately',
          inputSchema: {
            type: 'object',
            properties: {
              logGroupName: { type: 'string' },
              startTime: { type: 'string' },
              timezone: { type: 'string', default: 'UTC' }
            },
            required: ['logGroupName', 'startTime']
          }
        }
      ]
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      switch (name) {
        case 'analyze_logs_with_time':
          return await this.analyzeLogsWithTime(args);
        
        case 'get_time_and_logs':
          return await this.getTimeAndLogs(args);
        
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    });
  }

  private async callCloudWatchMCP(params: any): Promise<MCPResponse> {
    try {
      // Call the CloudWatch MCP using uvx
      const mcpRequest = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "query_logs",
          arguments: params
        }
      };

      const result = await this.executeCommand(
        'uvx',
        ['awslabs.cloudwatch-mcp-server@latest'],
        {
          AWS_PROFILE: process.env.AWS_PROFILE || 'default',
          FASTMCP_LOG_LEVEL: process.env.FASTMCP_LOG_LEVEL || 'ERROR'
        },
        JSON.stringify(mcpRequest)
      );

      const response = JSON.parse(result);
      
      if (response.error) {
        throw new Error(`CloudWatch MCP error: ${response.error.message}`);
      }

      return response.result;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to call CloudWatch MCP: ${error.message}`);
      } else {
        throw new Error(`Failed to call CloudWatch MCP: ${String(error)}`);
      }
    }
  }

  private async callTimeMCP(timezone: string = 'UTC'): Promise<MCPResponse> {
    try {
      // Call the time MCP using docker exec
      const mcpRequest = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "get_current_time", // Adjust based on your time MCP's actual tool name
          arguments: { timezone }
        }
      };

      const result = await this.executeCommand(
        'docker',
        ['exec', '-i', 'time-mcp-server', 'node', 'dist/index.js'],
        {},
        JSON.stringify(mcpRequest)
      );

      const response = JSON.parse(result);
      
      if (response.error) {
        throw new Error(`Time MCP error: ${response.error.message}`);
      }

      return response.result;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to call Time MCP: ${error.message}`);
      } else {
        throw new Error(`Failed to call Time MCP: ${String(error)}`);
      }
    }
  }

  private async analyzeLogsWithTime(args: any) {
    try {
      const { timezone = 'UTC', recentThreshold = '15m', ...logParams } = args;
      
      // Call both MCPs in parallel
      const [timeResponse, logsResponse] = await Promise.all([
        this.callTimeMCP(timezone),
        this.callCloudWatchMCP(logParams)
      ]);

      // Parse time response
      let currentTime: any;
      try {
        const timeText = timeResponse.content[0]?.text;
        currentTime = timeText ? JSON.parse(timeText) : null;
      } catch (e) {
        // If time response isn't JSON, treat it as plain text
        currentTime = {
          timestamp: new Date().toISOString(),
          raw_response: timeResponse.content[0]?.text
        };
      }

      // Parse logs response
      let logs: LogEntry[] = [];
      try {
        const logsText = logsResponse.content[0]?.text;
        const logsData = logsText ? JSON.parse(logsText) : null;
        
        // Handle different possible response formats from CloudWatch MCP
        if (logsData?.events) {
          logs = logsData.events;
        } else if (logsData?.logs) {
          logs = logsData.logs;
        } else if (Array.isArray(logsData)) {
          logs = logsData;
        }
      } catch (e) {
        // If logs response isn't JSON, try to extract info
        logs = [];
      }

      // Analyze timestamps
      const currentTimestamp = new Date(currentTime.timestamp || new Date());
      const thresholdMs = this.parseTimeThreshold(recentThreshold);
      const recentCutoff = new Date(currentTimestamp.getTime() - thresholdMs);

      const analysis = {
        currentTime: currentTime,
        totalLogs: logs.length,
        logAnalysis: logs.map((log, index) => {
          const logTime = new Date(log.timestamp);
          const timeDiff = this.formatTimeDifference(currentTimestamp.getTime() - logTime.getTime());
          const isRecent = logTime > recentCutoff;

          return {
            index,
            timestamp: log.timestamp,
            message: log.message?.substring(0, 200) + (log.message?.length > 200 ? '...' : ''),
            timeDifference: timeDiff,
            isRecent,
            logStream: log.logStream
          };
        }),
        summary: {
          recentLogs: logs.filter(log => new Date(log.timestamp) > recentCutoff).length,
          oldLogs: logs.filter(log => new Date(log.timestamp) <= recentCutoff).length,
          recentThreshold,
          timezone,
          oldestLog: logs.length > 0 ? logs[logs.length - 1]?.timestamp : null,
          newestLog: logs.length > 0 ? logs[0]?.timestamp : null
        }
      };

      return {
        content: [{
          type: 'text',
          text: JSON.stringify(analysis, null, 2)
        }]
      };
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to analyze logs with time: ${error.message}`);
      } else {
        throw new Error(`Failed to analyze logs with time: ${String(error)}`);
      }
    }
  }

  private async getTimeAndLogs(args: any) {
    try {
      const { timezone = 'UTC', ...logParams } = args;
      
      // Call both MCPs and return raw responses
      const [timeResponse, logsResponse] = await Promise.all([
        this.callTimeMCP(timezone),
        this.callCloudWatchMCP(logParams)
      ]);

      const result = {
        timeResponse: {
          source: 'time-mcp-server',
          data: timeResponse
        },
        logsResponse: {
          source: 'cloudwatch-mcp-server', 
          data: logsResponse
        },
        coordination: {
          timestamp: new Date().toISOString(),
          message: 'Successfully coordinated between Time MCP and CloudWatch MCP'
        }
      };

      return {
        content: [{
          type: 'text',
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to get time and logs: ${error.message}`);
      } else {
        throw new Error(`Failed to get time and logs: ${String(error)}`);
      }
    }
  }

  private parseTimeThreshold(threshold: string): number {
    const match = threshold.match(/^(\d+)([smhd])$/);
    if (!match) return 15 * 60 * 1000; // Default 15 minutes

    const value = parseInt(match[1]);
    const unit = match[2] as 's' | 'm' | 'h' | 'd';
    const multipliers: { [key in 's' | 'm' | 'h' | 'd']: number } = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
    return value * multipliers[unit];
  }

  private formatTimeDifference(diffMs: number): string {
    const isNegative = diffMs < 0;
    const absDiff = Math.abs(diffMs);
    
    const seconds = Math.floor(absDiff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    let result = '';
    if (days > 0) result = `${days}d ${hours % 24}h`;
    else if (hours > 0) result = `${hours}h ${minutes % 60}m`;
    else if (minutes > 0) result = `${minutes}m ${seconds % 60}s`;
    else result = `${seconds}s`;

    return isNegative ? `${result} in the future` : `${result} ago`;
  }

  private executeCommand(
    command: string, 
    args: string[], 
    env: Record<string, string> = {},
    stdin?: string
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...env }
      });

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      child.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      if (stdin) {
        child.stdin.write(stdin);
        child.stdin.end();
      }

      child.on('close', (code) => {
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(`Command failed (${code}): ${stderr || stdout}`));
        }
      });

      child.on('error', (error) => {
        reject(new Error(`Failed to execute command: ${error.message}`));
      });
    });
  }

  async start() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('MCP Coordinator Server running on stdio');
  }
}

const server = new MCPCoordinatorServer();
server.start().catch(console.error);