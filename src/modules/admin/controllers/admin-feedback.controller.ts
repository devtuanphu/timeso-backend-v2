import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminFeedbackService } from '../services/admin-feedback.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { AdminRoles } from '../decorators/admin-roles.decorator';
import { GetAdmin } from '../decorators/get-admin.decorator';
import { AdminRole } from '../entities/admin-account.entity';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { FeedbackQueryDto, ReplyFeedbackDto } from '../dto/feedback-query.dto';

@Controller('admin/feedbacks')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminFeedbackController {
  constructor(private readonly feedbackService: AdminFeedbackService) {}

  @Get()
  list(@Query() query: FeedbackQueryDto) {
    return this.feedbackService.list(query);
  }

  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.feedbackService.detail(id);
  }

  @Post(':id/reply')
  @AdminRoles(AdminRole.SUPER_ADMIN)
  reply(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplyFeedbackDto,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.feedbackService.reply(id, dto, admin);
  }
}
