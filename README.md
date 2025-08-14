# LiteLLM 高可用架构 AWS CDK 部署

本项目使用 AWS CDK 在 AWS 上部署高可用的 LiteLLM 服务，采用无服务器和托管服务架构，实现自动扩缩容、多可用区部署和企业级安全防护。

## 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│                         Internet                            │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
                    ┌─────────────────┐
                    │   ALB + ACM     │
                    │   (HTTPS)       │
                    └─────────────────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        │                     │                     │
        ▼                     ▼                     ▼
┌──────────────┐    ┌──────────────┐    ┌──────────────┐
│   ECS Task   │    │   ECS Task   │    │   ECS Task   │
│  (Fargate)   │    │  (Fargate)   │    │  (Fargate)   │
│   LiteLLM    │    │   LiteLLM    │    │   LiteLLM    │
└──────────────┘    └──────────────┘    └──────────────┘
        │                     │                     │
        ├─────────────────────┼─────────────────────┤
        │                     │                     │
        ▼                     ▼                     ▼
┌──────────────────────────────────────────────────────┐
│         Aurora PostgreSQL Serverless v2              │
│              (Multi-AZ, Encrypted)                   │
└──────────────────────────────────────────────────────┘
        │                     │                     │
        ▼                     ▼                     ▼
┌──────────────────────────────────────────────────────┐
│         ElastiCache Redis Cluster Mode               │
│              (Multi-AZ, Encrypted)                   │
└──────────────────────────────────────────────────────┘
```

## 功能特性

### 高可用性
- Multi-AZ 部署（跨3个可用区）
- Aurora PostgreSQL Serverless v2 自动扩缩容
- ElastiCache Redis 集群模式与自动故障转移
- ECS Fargate 自动扩缩容（基于CPU、内存、请求数）

### 安全性
- 全面的 KMS 加密（数据库、缓存、日志）
- Security Groups 最小权限原则
- VPC 私有子网部署
- VPC Endpoints 减少公网暴露
- 应用层安全（Rate Limiting、API认证）
- ALB 访问日志与 SSL/TLS 策略

### 性能优化
- ARM64 架构（Graviton2/3）降低成本
- Fargate Spot 实例混合部署
- VPC Endpoints 降低网络延迟
- Redis 集群模式支持水平扩展

### 可观测性
- CloudWatch Container Insights
- X-Ray 分布式追踪（可选）
- CloudWatch Logs 集中日志
- 自定义监控告警

## 前置要求

1. **AWS CLI** 配置完成
   ```bash
   aws configure
   ```

2. **Node.js** (>= 16.x)
   ```bash
   node --version
   ```

3. **AWS CDK CLI**
   ```bash
   npm install -g aws-cdk
   cdk --version
   ```

4. **AWS 账户权限**
   - AdministratorAccess 或等效权限
   - 或具有创建 VPC、ECS、RDS、ElastiCache、IAM 等资源的权限

## 快速开始

### 1. 克隆项目并安装依赖

```bash
git clone <repository>
cd litellm_HA
npm install
```

### 2. 配置环境变量

创建 `.env` 文件（可选）：
```bash
export AWS_ACCOUNT_ID=123456789012
export AWS_REGION=us-east-1
export DOMAIN_NAME=litellm.example.com  # 可选
export CERTIFICATE_ARN=arn:aws:acm:...  # 可选，需要先在ACM创建证书
```

### 3. Bootstrap CDK（首次部署）

```bash
npm run bootstrap
```

### 4. 部署

#### 开发环境部署
```bash
# 预览变更
npm run diff:dev

# 部署所有栈
npm run deploy:dev
```

#### 生产环境部署
```bash
# 预览变更
npm run diff:prod

# 部署所有栈（需要手动确认）
npm run deploy:prod
```

#### 分步部署
```bash
# 1. 部署网络栈
npm run deploy:network

# 2. 部署数据栈（PostgreSQL + Redis）
npm run deploy:data

# 3. 部署ECS栈
npm run deploy:ecs
```

## 配置说明

### 环境配置文件

编辑 `cdk.context.json` 来自定义部署配置：

```json
{
  "environment": "development",  // 或 "production"
  "region": "us-east-1",
  "vpcCidr": "10.0.0.0/16",
  "containerImage": "ghcr.io/berriai/litellm:main-latest",
  ...
}
```

### 环境差异

| 配置项 | 开发环境 | 生产环境 |
|--------|----------|----------|
| 可用区数量 | 2 | 3 |
| NAT Gateway | 1 | 2 |
| VPC Endpoints | 禁用 | 启用 |
| ECS 实例数 | 1-4 | 2-10 |
| 数据库自动暂停 | 10分钟 | 不暂停 |
| Redis 集群模式 | 禁用 | 启用 |
| X-Ray 追踪 | 禁用 | 启用 |

### LiteLLM 配置

在 `lib/ecs-stack.ts` 中配置 LiteLLM 环境变量：

```typescript
environment: {
  LITELLM_MASTER_KEY: 'sk-1234',  // 建议使用 Secrets Manager
  LITELLM_REQUEST_RATE_LIMIT: '100',
  LITELLM_CACHE_TTL: '3600',
  // 添加其他 LiteLLM 配置
}
```

## 访问服务

部署完成后，可以通过以下方式访问服务：

1. **通过 ALB 端点**
   ```bash
   # 获取 ALB DNS
   aws cloudformation describe-stacks \
     --stack-name LiteLLM-HA-ECS \
     --query 'Stacks[0].Outputs[?OutputKey==`ALBEndpoint`].OutputValue' \
     --output text
   ```

2. **配置自定义域名**（需要先配置 Route53 和 ACM 证书）
   ```bash
   https://your-domain.com
   ```

3. **API 测试**
   ```bash
   curl -X POST https://<ALB-DNS>/chat/completions \
     -H "Authorization: Bearer sk-1234" \
     -H "Content-Type: application/json" \
     -d '{
       "model": "gpt-3.5-turbo",
       "messages": [{"role": "user", "content": "Hello"}]
     }'
   ```

## 监控与运维

### CloudWatch Dashboard

访问自动创建的 Dashboard：
```bash
# 获取 Dashboard URL
aws cloudformation describe-stacks \
  --stack-name LiteLLM-HA-ECS \
  --query 'Stacks[0].Outputs[?OutputKey==`DashboardURL`].OutputValue' \
  --output text
```

### 日志查看

```bash
# 查看 ECS 日志
aws logs tail /ecs/LiteLLM-HA-ECS/litellm --follow

# 查看 ALB 访问日志
aws s3 ls s3://litellm-ha-ecs-alb-logs-<account-id>/
```

### 扩缩容

```bash
# 手动调整 ECS 服务容量
aws ecs update-service \
  --cluster LiteLLM-HA-ECS-cluster \
  --service <service-name> \
  --desired-count 5
```

## 成本优化建议

1. **使用 Fargate Spot**：已配置混合使用 Spot 实例（权重 2:1）
2. **使用 ARM 架构**：Graviton 实例成本低 20%
3. **合理配置自动扩缩容**：根据实际负载调整阈值
4. **使用 Aurora Serverless v2**：按需计费，自动扩缩容
5. **配置 S3 生命周期**：自动清理旧日志

## 故障排查

### 常见问题

1. **ECS 任务无法启动**
   - 检查 CloudWatch Logs
   - 验证 Security Groups 配置
   - 确认 Secrets Manager 权限

2. **数据库连接失败**
   - 检查网络连通性
   - 验证数据库凭证
   - 确认 Security Groups 规则

3. **高延迟问题**
   - 检查 ECS 任务 CPU/内存使用率
   - 验证 Redis 缓存命中率
   - 查看 Aurora 性能指标

### 调试命令

```bash
# ECS Exec 进入容器调试
aws ecs execute-command \
  --cluster LiteLLM-HA-ECS-cluster \
  --task <task-id> \
  --container litellm \
  --interactive \
  --command "/bin/bash"

# 查看任务定义
aws ecs describe-task-definition \
  --task-definition <task-definition-arn>

# 查看服务事件
aws ecs describe-services \
  --cluster LiteLLM-HA-ECS-cluster \
  --services <service-name>
```

## 清理资源

销毁所有资源以避免持续计费：

```bash
# 开发环境
npm run destroy:dev

# 生产环境（需要确认）
npm run destroy:prod
```

**注意**：
- 删除前请确保已备份重要数据
- 某些资源（如 S3 存储桶）可能需要手动清空后才能删除
- RDS 快照会保留，需要手动删除

## 安全最佳实践

1. **定期更新依赖**
   ```bash
   npm update
   npm audit fix
   ```

2. **轮换密钥**
   - 定期更新 Secrets Manager 中的密钥
   - 使用 AWS Systems Manager Parameter Store 管理配置

3. **启用 AWS GuardDuty** 进行威胁检测

4. **配置 AWS Config** 进行合规性审计

5. **使用 AWS CloudTrail** 记录 API 调用

## 贡献指南

欢迎贡献！请遵循以下步骤：

1. Fork 项目
2. 创建特性分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送到分支 (`git push origin feature/AmazingFeature`)
5. 开启 Pull Request

## 许可证

本项目采用 MIT 许可证 - 查看 [LICENSE](LICENSE) 文件了解详情。

## 支持

如有问题或需要帮助，请：
- 提交 [Issue](https://github.com/xxx/issues)
- 查看 [Wiki](https://github.com/xxx/wiki)
- 联系运维团队

## 更新日志

### v1.0.0
- 初始版本发布
- 支持 Multi-AZ 高可用部署
- 集成 Aurora Serverless v2 和 ElastiCache
- 实现自动扩缩容
- 添加应用层安全防护