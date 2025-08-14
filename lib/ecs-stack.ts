import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as autoscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export interface EcsStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly ecsSecurityGroup: ec2.SecurityGroup;
  readonly albSecurityGroup: ec2.SecurityGroup;
  readonly databaseSecret: secretsmanager.Secret;
  readonly databaseEndpoint: string;
  readonly databasePort: string;
  readonly redisSecret: secretsmanager.Secret;
  readonly redisEndpoint: string;
  readonly redisPort: string;
  readonly domainName?: string;
  readonly certificateArn?: string;
  readonly containerImage?: string;
  readonly cpu?: number;
  readonly memory?: number;
  readonly desiredCount?: number;
  readonly minCapacity?: number;
  readonly maxCapacity?: number;
  readonly targetCpuUtilization?: number;
  readonly enableXRay?: boolean;
}

export class EcsStack extends cdk.Stack {
  public readonly cluster: ecs.Cluster;
  public readonly service: ecs.FargateService;
  public readonly alb: elbv2.ApplicationLoadBalancer;

  constructor(scope: Construct, id: string, props: EcsStackProps) {
    super(scope, id, props);

    const config = {
      domainName: props.domainName ?? 'litellm.example.com',
      containerImage: props.containerImage ?? 'ghcr.io/berriai/litellm:main-latest',
      cpu: props.cpu ?? 1024, // 1 vCPU
      memory: props.memory ?? 2048, // 2 GB
      desiredCount: props.desiredCount ?? 2,
      minCapacity: props.minCapacity ?? 2,
      maxCapacity: props.maxCapacity ?? 10,
      targetCpuUtilization: props.targetCpuUtilization ?? 70,
      enableXRay: props.enableXRay ?? true,
    };

    // 创建ECS集群
    this.cluster = new ecs.Cluster(this, 'EcsCluster', {
      vpc: props.vpc,
      clusterName: `${this.stackName}-cluster`,
      containerInsights: true, // 启用Container Insights
      enableFargateCapacityProviders: true,
    });

    // 创建日志组
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/ecs/${this.stackName}/litellm`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // 创建Task定义
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
      cpu: config.cpu,
      memoryLimitMiB: config.memory,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64, // 使用Graviton2
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    // 添加X-Ray权限（如果启用）
    if (config.enableXRay) {
      taskDefinition.addToTaskRolePolicy(new iam.PolicyStatement({
        actions: [
          'xray:PutTraceSegments',
          'xray:PutTelemetryRecords',
        ],
        resources: ['*'],
      }));
    }

    // 添加Secrets Manager权限
    taskDefinition.addToTaskRolePolicy(new iam.PolicyStatement({
      actions: [
        'secretsmanager:GetSecretValue',
      ],
      resources: [
        props.databaseSecret.secretArn,
        props.redisSecret.secretArn,
      ],
    }));

    // 添加Parameter Store权限
    taskDefinition.addToTaskRolePolicy(new iam.PolicyStatement({
      actions: [
        'ssm:GetParameter',
        'ssm:GetParameters',
        'ssm:GetParametersByPath',
      ],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter/${this.stackName}/*`,
      ],
    }));

    // 创建主容器
    const container = taskDefinition.addContainer('litellm', {
      image: ecs.ContainerImage.fromRegistry(config.containerImage),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'litellm',
        logGroup: logGroup,
      }),
      healthCheck: {
        command: ['CMD-SHELL', 'curl -f http://localhost:4000/health || exit 1'],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(60),
      },
      environment: {
        // 基础配置
        PORT: '4000',
        LITELLM_MODE: 'PRODUCTION',
        
        // 数据库配置
        DATABASE_URL: `postgresql://${props.databaseSecret.secretValueFromJson('username').unsafeUnwrap()}:${props.databaseSecret.secretValueFromJson('password').unsafeUnwrap()}@${props.databaseEndpoint}:${props.databasePort}/litellm?sslmode=require`,
        
        // Redis配置
        REDIS_HOST: props.redisEndpoint,
        REDIS_PORT: props.redisPort,
        REDIS_PASSWORD: props.redisSecret.secretValue.unsafeUnwrap(),
        REDIS_SSL: 'true',
        
        // 应用层安全配置
        LITELLM_MASTER_KEY: 'sk-1234', // 应该从Secrets Manager获取
        LITELLM_SALT_KEY: 'sk-salt', // 应该从Secrets Manager获取
        
        // 健康检查配置 - 跳过认证
        LITELLM_HEALTH_ENDPOINT_SKIP_AUTH: 'true',
        
        // Rate Limiting配置（应用层防护）
        LITELLM_REQUEST_RATE_LIMIT: '100', // 每分钟请求数
        LITELLM_REQUEST_RATE_LIMIT_WINDOW: '60', // 时间窗口（秒）
        
        // 日志配置
        LITELLM_LOG_LEVEL: 'INFO',
        LITELLM_JSON_LOGS: 'true',
        
        // 性能配置
        LITELLM_CACHE_TTL: '3600',
        LITELLM_CACHE_ENABLED: 'true',
        
        // OpenTelemetry/X-Ray配置
        ...(config.enableXRay ? {
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4317',
          OTEL_SERVICE_NAME: 'litellm',
          AWS_XRAY_TRACING_NAME: 'litellm',
          _AWS_XRAY_DAEMON_ADDRESS: 'localhost:2000',
        } : {}),
      },
      secrets: {
        // 可以添加更多的敏感配置从Secrets Manager获取
      },
    });

    // 添加端口映射
    container.addPortMappings({
      containerPort: 4000,
      protocol: ecs.Protocol.TCP,
    });

    // 如果启用X-Ray，添加X-Ray sidecar容器
    if (config.enableXRay) {
      taskDefinition.addContainer('xray-daemon', {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/xray/aws-xray-daemon:latest'),
        memoryLimitMiB: 256,
        logging: ecs.LogDrivers.awsLogs({
          streamPrefix: 'xray',
          logGroup: logGroup,
        }),
        portMappings: [
          {
            containerPort: 2000,
            protocol: ecs.Protocol.UDP,
          },
          {
            containerPort: 2000,
            protocol: ecs.Protocol.TCP,
          },
        ],
      });
    }

    // 创建Application Load Balancer
    this.alb = new elbv2.ApplicationLoadBalancer(this, 'ALB', {
      vpc: props.vpc,
      internetFacing: true,
      securityGroup: props.albSecurityGroup,
      loadBalancerName: `${this.stackName}-alb`,
      idleTimeout: cdk.Duration.seconds(60),
      http2Enabled: true,
      ipAddressType: elbv2.IpAddressType.IPV4,
      deletionProtection: false,
    });

    // 启用访问日志
    const accessLogsBucket = new cdk.aws_s3.Bucket(this, 'ALBAccessLogs', {
      bucketName: `${this.stackName.toLowerCase()}-alb-logs-${this.account}`,
      encryption: cdk.aws_s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [
        {
          id: 'delete-old-logs',
          expiration: cdk.Duration.days(30),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    this.alb.logAccessLogs(accessLogsBucket);

    // 创建目标组
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
      vpc: props.vpc,
      port: 4000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      healthCheck: {
        enabled: true,
        path: '/health',
        protocol: elbv2.Protocol.HTTP,
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
        timeout: cdk.Duration.seconds(5),
        interval: cdk.Duration.seconds(30),
        healthyHttpCodes: '200,401', // 接受401作为健康状态，因为LiteLLM健康检查需要认证
      },
      deregistrationDelay: cdk.Duration.seconds(30),
      stickinessCookieDuration: cdk.Duration.hours(1),
      stickinessCookieName: 'LITELLM_SESSION',
    });

    // 创建HTTP监听器（重定向到HTTPS）
    const httpListener = this.alb.addListener('HttpListener', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultAction: elbv2.ListenerAction.redirect({
        protocol: 'HTTPS',
        port: '443',
        permanent: true,
      }),
    });

    // 创建HTTPS监听器（如果提供了证书）或HTTP监听器作为默认
    if (props.certificateArn) {
      const certificate = acm.Certificate.fromCertificateArn(
        this,
        'Certificate',
        props.certificateArn
      );

      const httpsListener = this.alb.addListener('HttpsListener', {
        port: 443,
        protocol: elbv2.ApplicationProtocol.HTTPS,
        certificates: [certificate],
        sslPolicy: elbv2.SslPolicy.TLS13_RES,
        defaultTargetGroups: [targetGroup],
      });
    } else {
      // 如果没有提供证书，使用HTTP监听器
      httpListener.addTargetGroups('DefaultTargets', {
        targetGroups: [targetGroup],
      });
    }

    // 创建Fargate服务
    this.service = new ecs.FargateService(this, 'FargateService', {
      cluster: this.cluster,
      taskDefinition: taskDefinition,
      desiredCount: config.desiredCount,
      assignPublicIp: true, // 使用默认VPC时需要公共IP
      securityGroups: [props.ecsSecurityGroup],
      vpcSubnets: {
        subnetType: ec2.SubnetType.PUBLIC, // 使用公有子网
      },
      healthCheckGracePeriod: cdk.Duration.seconds(60),
      platformVersion: ecs.FargatePlatformVersion.LATEST,
      capacityProviderStrategies: [
        {
          capacityProvider: 'FARGATE_SPOT',
          weight: 2,
          base: 0,
        },
        {
          capacityProvider: 'FARGATE',
          weight: 1,
          base: 1,
        },
      ],
      enableExecuteCommand: true, // 启用ECS Exec用于调试
    });

    // 将服务附加到目标组
    this.service.attachToApplicationTargetGroup(targetGroup);

    // 配置自动扩缩容
    const scaling = this.service.autoScaleTaskCount({
      minCapacity: config.minCapacity,
      maxCapacity: config.maxCapacity,
    });

    // CPU利用率扩缩容
    scaling.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: config.targetCpuUtilization,
      scaleInCooldown: cdk.Duration.seconds(60),
      scaleOutCooldown: cdk.Duration.seconds(60),
    });

    // 内存利用率扩缩容
    scaling.scaleOnMemoryUtilization('MemoryScaling', {
      targetUtilizationPercent: 75,
      scaleInCooldown: cdk.Duration.seconds(60),
      scaleOutCooldown: cdk.Duration.seconds(60),
    });

    // 基于ALB请求数的扩缩容（仅在目标组被附加到监听器后配置）
    if (props.certificateArn || !props.certificateArn) {
      scaling.scaleOnRequestCount('RequestCountScaling', {
        requestsPerTarget: 1000,
        targetGroup: targetGroup,
        scaleInCooldown: cdk.Duration.seconds(60),
        scaleOutCooldown: cdk.Duration.seconds(60),
      });
    }

    // 创建CloudWatch Dashboard
    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `${this.stackName}-dashboard`,
    });

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'ECS Service Metrics',
        left: [
          this.service.metricCpuUtilization(),
          this.service.metricMemoryUtilization(),
        ],
        right: [
          this.service.metric('DesiredTaskCount'),
          this.service.metric('RunningTaskCount'),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'ALB Metrics',
        left: [
          new cloudwatch.Metric({
            namespace: 'AWS/ApplicationELB',
            metricName: 'RequestCount',
            dimensionsMap: {
              LoadBalancer: this.alb.loadBalancerFullName,
            },
            statistic: 'Sum',
          }),
          new cloudwatch.Metric({
            namespace: 'AWS/ApplicationELB',
            metricName: 'TargetResponseTime',
            dimensionsMap: {
              LoadBalancer: this.alb.loadBalancerFullName,
            },
            statistic: 'Average',
          }),
        ],
      })
    );

    // 输出
    new cdk.CfnOutput(this, 'ALBEndpoint', {
      value: this.alb.loadBalancerDnsName,
      description: 'Application Load Balancer DNS Name',
      exportName: `${this.stackName}-ALB-DNS`,
    });

    new cdk.CfnOutput(this, 'ServiceName', {
      value: this.service.serviceName,
      description: 'ECS Service Name',
      exportName: `${this.stackName}-Service-Name`,
    });

    new cdk.CfnOutput(this, 'ClusterName', {
      value: this.cluster.clusterName,
      description: 'ECS Cluster Name',
      exportName: `${this.stackName}-Cluster-Name`,
    });

    new cdk.CfnOutput(this, 'DashboardURL', {
      value: `https://console.aws.amazon.com/cloudwatch/home?region=${this.region}#dashboards:name=${dashboard.dashboardName}`,
      description: 'CloudWatch Dashboard URL',
    });
  }
}