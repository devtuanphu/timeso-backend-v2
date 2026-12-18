import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { GetUser } from '../auth/decorators/get-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  JOB_POSTING_IMAGE_MAX_FILES,
  jobPostingImageMulterConfig,
} from '../../common/utils/multer-config';
import { StoreOwnerOnly } from './guards/store-owner-only.decorator';
import { StoreOwnerOnlyGuard } from './guards/store-owner-only.guard';
import { JobPostingService } from './job-posting.service';
import {
  ChangeJobPostingStatusDto,
  CreateJobPostingDto,
  ListJobPostingsQueryDto,
  ListOpenJobPostingsQueryDto,
  UpdateJobPostingDto,
} from './dto/job-posting.dto';

/**
 * Real recruitment postings ("tin tuyển dụng").
 *
 * Route ordering note: `StoresController` registers a catch-all `@Get(':id')`.
 * Every route here has at least two segments after `/stores`, so none can be
 * shadowed by it. Within this controller the literal `job-postings/mine` and
 * `:storeId/job-postings/open[/...]` routes are declared BEFORE the
 * `:storeId/job-postings/:postingId` routes, so `/open` is never captured as a
 * `:postingId`.
 *
 * Owner writes/reads are `@StoreOwnerOnly()` (the guard resolves the store from
 * the `:storeId` path param). The staff open routes and `/mine` are deliberately
 * undecorated: the guard passes them through and the service authorizes them —
 * `/mine` scopes to the stores the caller owns (C1); the open routes allow any
 * authenticated user but expose only PUBLISHED, non-expired postings of an
 * ACTIVE store (E6), the same pattern as the applicant position picker.
 */
@ApiTags('Cửa hàng - Tin tuyển dụng')
@ApiBearerAuth()
@Controller('stores')
@UseGuards(JwtAuthGuard, StoreOwnerOnlyGuard)
export class JobPostingController {
  constructor(private readonly jobPostingService: JobPostingService) {}

  @StoreOwnerOnly()
  @Post(':storeId/job-postings')
  @ApiOperation({ summary: 'Tạo tin tuyển dụng (chủ cửa hàng)' })
  async create(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Body() body: CreateJobPostingDto,
    @GetUser() user: any,
  ) {
    return this.jobPostingService.create(storeId, user?.userId, body);
  }

  @StoreOwnerOnly()
  @Post(':storeId/job-postings/images')
  @UseInterceptors(
    FilesInterceptor('files', JOB_POSTING_IMAGE_MAX_FILES, jobPostingImageMulterConfig),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Tải ảnh tin tuyển dụng (chủ cửa hàng)' })
  async uploadImages(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @UploadedFiles() files: Express.Multer.File[],
    @GetUser() user: any,
  ) {
    return this.jobPostingService.uploadImages(storeId, user?.userId, files);
  }

  @Get('job-postings/mine')
  @ApiOperation({
    summary: 'Tin tuyển dụng của tất cả cửa hàng tôi sở hữu (chủ cửa hàng)',
  })
  async listMine(
    @Query() query: ListJobPostingsQueryDto,
    @GetUser() user: any,
  ) {
    return this.jobPostingService.listMine(user?.userId, query);
  }

  @Get(':storeId/job-postings/open')
  @ApiOperation({ summary: 'Danh sách tin đang tuyển của cửa hàng (nhân viên)' })
  async listOpenForStaff(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Query() query: ListOpenJobPostingsQueryDto,
  ) {
    return this.jobPostingService.listOpenForStaff(storeId, query);
  }

  @Get(':storeId/job-postings/open/:postingId')
  @ApiOperation({ summary: 'Chi tiết tin đang tuyển (nhân viên)' })
  async getOpenForStaff(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('postingId', new ParseUUIDPipe()) postingId: string,
  ) {
    return this.jobPostingService.getOpenForStaff(storeId, postingId);
  }

  @StoreOwnerOnly()
  @Get(':storeId/job-postings')
  @ApiOperation({ summary: 'Danh sách tin tuyển dụng của cửa hàng (chủ cửa hàng)' })
  async listForStore(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Query() query: ListJobPostingsQueryDto,
    @GetUser() user: any,
  ) {
    return this.jobPostingService.listForStore(storeId, user?.userId, query);
  }

  @StoreOwnerOnly()
  @Get(':storeId/job-postings/:postingId')
  @ApiOperation({ summary: 'Chi tiết tin tuyển dụng (chủ cửa hàng)' })
  async getForOwner(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('postingId', new ParseUUIDPipe()) postingId: string,
    @GetUser() user: any,
  ) {
    return this.jobPostingService.getForOwner(storeId, user?.userId, postingId);
  }

  @StoreOwnerOnly()
  @Patch(':storeId/job-postings/:postingId')
  @ApiOperation({ summary: 'Chỉnh sửa tin tuyển dụng (chủ cửa hàng)' })
  async update(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('postingId', new ParseUUIDPipe()) postingId: string,
    @Body() body: UpdateJobPostingDto,
    @GetUser() user: any,
  ) {
    return this.jobPostingService.update(storeId, user?.userId, postingId, body);
  }

  @StoreOwnerOnly()
  @Patch(':storeId/job-postings/:postingId/status')
  @ApiOperation({ summary: 'Đổi trạng thái tin tuyển dụng (chủ cửa hàng)' })
  async changeStatus(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('postingId', new ParseUUIDPipe()) postingId: string,
    @Body() body: ChangeJobPostingStatusDto,
    @GetUser() user: any,
  ) {
    return this.jobPostingService.changeStatus(
      storeId,
      user?.userId,
      postingId,
      body,
    );
  }

  @StoreOwnerOnly()
  @Delete(':storeId/job-postings/:postingId')
  @ApiOperation({ summary: 'Xoá tin tuyển dụng (chủ cửa hàng)' })
  async remove(
    @Param('storeId', new ParseUUIDPipe()) storeId: string,
    @Param('postingId', new ParseUUIDPipe()) postingId: string,
    @GetUser() user: any,
  ) {
    return this.jobPostingService.remove(storeId, user?.userId, postingId);
  }
}
