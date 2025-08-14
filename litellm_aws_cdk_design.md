# AWS CDK 部署 LiteLLM 高可用架构设计方案

## 一、架构目标

本方案旨在通过 AWS CDK 部署高可用的 LiteLLM 服务，将 Redis 与 PostgreSQL 拆分为 AWS 托管服务（ElastiCache 与 Aurora/RDS），其余后端服务运行在 ECS 中，实现：

- 高可用（Multi-AZ）
- 弹性伸缩（Auto Scaling）
- 可观测（CloudWatch + X-Ray）
- 安全合规（加密、最小权限、WAF）
- 成本优化（Graviton、Serverless、VPC Endpoint）

---

## 二、架构概览

### 1. 网络层
- **VPC（3 AZ）**
  - 公有子网：ALB、NAT Gateway
  - 私有子网：ECS、Aurora/RDS、ElastiCache
- **VPC Endpoints**：Secrets Manager、SSM、ECR、CloudWatch、Bedrock（可选）

### 2. 数据层
- **PostgreSQL**：Aurora PostgreSQL Serverless v2 或 RDS PostgreSQL Multi-AZ
- **Redis**：ElastiCache for Redis（Cluster Mode Enabled + Multi-AZ）

### 3. 计算层
- **ECS Cluster**：Fargate ARM64（推荐）或 EC2 Graviton
- **ECS Services**：
  - `litellm-api`（主 API）
  - `litellm-worker`（异步任务，可选）

### 4. 安全与访问
- **ALB + ACM 证书**：HTTPS加密传输
- **Security Groups 最小权限**：精细化网络访问控制
- **ALB级别的限流**：通过目标组健康检查和连接限制
- **应用层安全**：Rate Limiting中间件、API认证授权

### 5. 可观测
- **CloudWatch Logs & Metrics**
- **X-Ray / OpenTelemetry**

---

## 三、CDK 项目结构

```plaintext
lib/
  network-stack.ts        # VPC / Subnets / Endpoints / SG / NAT
  data-postgres-stack.ts  # Aurora/RDS + Secrets
  data-redis-stack.ts     # ElastiCache + Secrets
  ecs-stack.ts            # ECS Cluster / Service / ALB / WAF
bin/
  app.ts
```

---

## 四、CDK 核心模块示例

### 1. Network Stack

```ts
// network-stack.ts
import * as ec2 from 'aws-cdk-lib/aws-ec2';

// 创建 VPC、子网、安全组、VPC Endpoints
```

### 2. PostgreSQL Stack

```ts
// data-postgres-stack.ts
import * as rds from 'aws-cdk-lib/aws-rds';

// 创建 Aurora PostgreSQL Serverless v2 + Secrets
```

### 3. Redis Stack

```ts
// data-redis-stack.ts
import * as elasticache from 'aws-cdk-lib/aws-elasticache';

// 创建 ElastiCache Redis + Secrets
```

### 4. ECS Stack

```ts
// ecs-stack.ts
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';

// 创建 ECS Fargate / EC2 Graviton + ALB + AutoScaling + 应用层安全
```

### 5. app.ts

```ts
// app.ts
import { NetworkStack } from '../lib/network-stack';
import { DataPostgresStack } from '../lib/data-postgres-stack';
import { DataRedisStack } from '../lib/data-redis-stack';
import { EcsStack } from '../lib/ecs-stack';

// 组合 Stack
```

---

## 五、安全与合规建议

- **加密**：全面启用 KMS（Aurora、ElastiCache、ECR、CloudWatch、S3）
- **IAM 最小权限**：ECS Task Role 仅能访问必要的 Secrets/Parameters
- **应用层防护**：
  - 在 LiteLLM 应用中集成 Rate Limiting 中间件（如 Express Rate Limit）
  - 实现 API Key 或 JWT 认证机制
  - 添加请求验证和输入清理
  - 实现 IP 白名单/黑名单功能
- **ALB 安全配置**：
  - 启用访问日志记录
  - 配置 SSL/TLS 策略（仅允许 TLS 1.2+）
  - 设置连接超时和空闲超时
  - 限制每个目标的最大连接数
- **网络层防护**：
  - Security Groups 精细化配置（仅开放必要端口）
  - NACL 作为额外的网络层防护
  - VPC Flow Logs 监控异常流量
- **日志与审计**：CloudTrail + S3 长期归档 + CloudWatch Logs Insights 异常检测

---

## 六、成本优化建议

- **计算**：Fargate ARM64 或 EC2 c7g
- **数据库**：Aurora Serverless v2 弹性扩缩
- **网络**：通过 VPC Endpoints 降低 NAT 流量成本
- **缓存**：Redis 分片按需扩展，避免过度预留

---

## 七、后续扩展

- **多 Region 容灾**：Aurora Global Database + ElastiCache Global Datastore
- **CI/CD**：CodePipeline + CodeBuild 自动部署
- **Bedrock 私网接入**：VPC Endpoint 直连，提升安全与性能
