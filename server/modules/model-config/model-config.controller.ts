import { AdminGuard } from '@server/common/guards/admin.guard';
import { Controller, Get, Patch, Post, Body, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, type JwtPayload } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { IsString, IsOptional, IsNumber, IsIn, Min, Max, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';
import { ModelConfigService } from './model-config.service';
import { ModelBalanceService } from './model-balance.service';
import type {
  ModelConfig,
  UpdateModelConfigRequest,
  TestConnectionResponse,
  TestConnectionRequest,
  ModelBalanceResponse,
} from '@shared/api.interface';

class TestConnectionDto implements TestConnectionRequest {
  @IsOptional()
  @IsString()
  apiBaseUrl?: string;

  @IsOptional()
  @IsString()
  apiKey?: string;

  @IsOptional()
  @IsString()
  modelName?: string;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber()
  @Type(() => Number)
  @Min(0)
  @Max(2)
  temperature?: number | null;
}

class UpdateModelConfigDto implements UpdateModelConfigRequest {
  @IsOptional()
  @IsString()
  apiBaseUrl?: string;

  @IsOptional()
  @IsString()
  apiKey?: string;

  @IsOptional()
  @IsString()
  modelName?: string;

  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber()
  @Type(() => Number)
  @Min(0)
  @Max(2)
  temperature?: number | null;

  @IsOptional()
  @IsString()
  @IsIn(['auto', 'country', 'serbian', 'english', 'chinese'])
  emailLanguage?: 'auto' | 'country' | 'serbian' | 'english' | 'chinese';

  @IsOptional()
  @IsString()
  senderSignature?: string;
}

@UseGuards(JwtAuthGuard)
@Controller('api/model-config')
export class ModelConfigController {
  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly modelBalanceService: ModelBalanceService,
  ) {}

  @Get()
  async getConfig(@CurrentUser() user: JwtPayload): Promise<ModelConfig> {
    return this.modelConfigService.getConfig(user.userId);
  }

  /** 可选模型列表（带中文描述），供设置页下拉框使用 */
  @Get('models')
  async listModels(
    @CurrentUser() user: JwtPayload,
  ): Promise<{ models: Array<{ id: string; description: string }>; live: boolean }> {
    return this.modelConfigService.listModels(user.userId);
  }

  @Patch()
  async updateConfig(
    @CurrentUser() user: JwtPayload,
    @Body() dto: UpdateModelConfigDto,
  ): Promise<ModelConfig> {
    return this.modelConfigService.updateConfig(user.userId, dto);
  }

  /** 诊断：用真实配置发一段指定长度的 prompt，测中转在不同长度下的响应 */
  @Post('debug-length')
  @UseGuards(JwtAuthGuard, AdminGuard)
  async debugLength(
    @CurrentUser() user: JwtPayload,
    @Body() dto: { chars?: number; jsonMode?: boolean; messages?: Array<{role: string; content: string}>; temperature?: number; modelName?: string },
  ): Promise<unknown> {
    return this.modelConfigService.debugPromptLength(user.userId, dto.chars ?? 100, dto.jsonMode ?? false, dto.messages, dto.temperature, dto.modelName);
  }

  @Post('test')
  async testConnection(
    @CurrentUser() user: JwtPayload,
    @Body() dto: TestConnectionDto,
  ): Promise<TestConnectionResponse> {
    return this.modelConfigService.testConnection(user.userId, dto);
  }

  /** 手动检查模型剩余额度 / Token（表单里的值优先，未填则用已保存的配置） */
  @Post('balance')
  async checkBalance(
    @CurrentUser() user: JwtPayload,
    @Body() dto: TestConnectionDto,
  ): Promise<ModelBalanceResponse> {
    // 表单里没填密钥时用该用户已保存的（getConfig 只返回 apiKeySet，拿不到明文）
    const creds = await this.modelConfigService.getCredentialsForProbe(user.userId, dto);
    return this.modelBalanceService.check(creds);
  }
}
