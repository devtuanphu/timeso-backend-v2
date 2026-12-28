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
  Request,
  Res,
  BadRequestException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ChatGroupsService } from './chat-groups.service';
import { ChatGateway } from './chat.gateway';
import { CreateChatGroupDto } from './dto/create-chat-group.dto';
import { UpdateChatGroupDto } from './dto/update-chat-group.dto';
import { AddMembersDto } from './dto/add-members.dto';
import type { Response } from 'express';
import { ChatMessageCommandService } from './chat-message-command.service';
import { ChatMessageQueryService } from './chat-message-query.service';
import {
  CatchUpMessagesQueryDto,
  ChatContactsQueryDto,
  ChatGroupListV2QueryDto,
  HistoryMessagesQueryDto,
  LegacyChatPaginationQueryDto,
  LegacyChatPageQueryDto,
  LegacyChatMediaQueryDto,
  MarkChatGroupDeliveredDto,
  MarkChatGroupReadDto,
  OpenDirectChatDto,
  SearchChatMessagesQueryDto,
  SendChatImageDto,
  SendChatMessageDto,
} from './dto/chat-v2.dto';
import { ChatRuntimeHttpGuard } from './chat-runtime-http.guard';
import { ChatAbuseProtectionService } from './chat-abuse-protection.service';
import { groupAvatarMulterConfig } from './group-avatar-upload';
import {
  chatImageInvalid,
  chatImageMulterConfig,
} from './chat-image-upload';

@ApiTags('Chat Groups')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ChatRuntimeHttpGuard)
@Controller('chat-groups')
export class ChatGroupsController {
  constructor(
    private readonly chatGroupsService: ChatGroupsService,
    private readonly chatGateway: ChatGateway,
    private readonly messageCommands: ChatMessageCommandService,
    private readonly messageQueries: ChatMessageQueryService,
    private readonly abuseProtection: ChatAbuseProtectionService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Tạo nhóm chat mới' })
  async createGroup(@Body() dto: CreateChatGroupDto, @Request() req) {
    const group = await this.chatGroupsService.createGroup(dto, req.user.userId);

    // Add members to WebSocket rooms
    dto.memberIds.forEach((memberId) => {
      this.chatGateway.joinGroup(memberId, group.id);
    });

    return group;
  }

  @Post('direct')
  @ApiOperation({ summary: 'Mở (hoặc tạo) chat riêng với một thành viên cùng cửa hàng' })
  async openDirectChat(@Body() dto: OpenDirectChatDto, @Request() req) {
    this.abuseProtection.assertHttp('list', req.user.userId, req.ip);
    const group = await this.chatGroupsService.openDirectChat(
      dto.storeId,
      dto.targetAccountId,
      req.user.userId,
    );
    this.chatGateway.joinGroup(req.user.userId, group.id);
    this.chatGateway.joinGroup(dto.targetAccountId, group.id);
    return group;
  }

  @Get('contacts')
  @ApiOperation({ summary: 'Những người đã chat chung với mình trong cửa hàng' })
  @ApiQuery({ name: 'storeId', required: true })
  async getChatContacts(@Query() query: ChatContactsQueryDto, @Request() req) {
    this.abuseProtection.assertHttp('list', req.user.userId, req.ip);
    return this.chatGroupsService.getChatContacts(query.storeId, req.user.userId);
  }

  @Get()
  @ApiOperation({ summary: 'Lấy danh sách nhóm chat theo cửa hàng (hoặc tất cả nếu không chỉ định)' })
  @ApiQuery({ name: 'storeId', required: false })
  async getGroupsByStore(
    @Query() query: LegacyChatPaginationQueryDto,
    @Request() req,
  ) {
    this.abuseProtection.assertHttp('list', req.user.userId, req.ip);
    const result = await this.messageQueries.getAuthorizedLegacyGroupList(
      req.user.userId,
      query,
    );
    // Released clients expect a plain array. The bounded V2 query avoids the
    // former all-messages relation hydration while preserving that shape.
    return result.data;
  }

  @Get('v2')
  @ApiOperation({ summary: 'Lấy danh sách nhóm chat bằng cursor' })
  async getGroupsV2(
    @Query() query: ChatGroupListV2QueryDto,
    @Request() req,
  ) {
    this.abuseProtection.assertHttp('list', req.user.userId, req.ip);
    return this.messageQueries.getAuthorizedGroupListV2(
      req.user.userId,
      query,
    );
  }

  @Get('unread/total')
  @ApiOperation({ summary: 'Lấy tổng số tin nhắn chưa đọc' })
  async getTotalUnreadCount(@Request() req) {
    this.abuseProtection.assertHttp('unread', req.user.userId, req.ip);
    return this.messageQueries.getTotalUnreadCount(req.user.userId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Lấy chi tiết nhóm chat' })
  async getGroupDetails(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req,
  ) {
    return this.chatGroupsService.getGroupDetails(id, req.user.userId);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Cập nhật thông tin nhóm' })
  async updateGroup(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateChatGroupDto,
    @Request() req,
  ) {
    return this.chatGroupsService.updateGroupSettings(id, dto, req.user.userId);
  }

  @Post(':id/avatar')
  @ApiOperation({ summary: 'Đổi ảnh đại diện nhóm (admin nhóm), multipart field "file"' })
  @UseInterceptors(FileInterceptor('file', groupAvatarMulterConfig))
  async updateGroupAvatar(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Request() req,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Hãy chọn một ảnh JPG, PNG hoặc WEBP');
    }
    return this.chatGroupsService.updateGroupAvatar(id, file.buffer, req.user.userId);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Giải tán nhóm chat (người tạo nhóm)' })
  async deleteGroup(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    return this.chatGroupsService.disbandGroup(id, req.user.userId);
  }

  @Post(':id/clear')
  @ApiOperation({ summary: 'Xoá hộp thoại (chỉ với người dùng hiện tại)' })
  async clearConversation(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req,
  ) {
    return this.chatGroupsService.clearConversation(id, req.user.userId);
  }

  // Members
  @Get(':id/members')
  @ApiOperation({ summary: 'Lấy danh sách thành viên' })
  async getMembers(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    const members = await this.chatGroupsService.getGroupMembers(id, req.user.userId);

    // Add online status
    const membersWithStatus = members.map((member) => ({
      ...member,
      isOnline: this.chatGateway.isUserOnline(member.accountId),
    }));

    return membersWithStatus;
  }

  @Post(':id/members')
  @ApiOperation({ summary: 'Thêm thành viên vào nhóm' })
  async addMembers(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddMembersDto,
    @Request() req,
  ) {
    const group = await this.chatGroupsService.addMembers(
      id,
      dto.memberIds,
      req.user.userId,
    );

    // Add new members to WebSocket rooms
    dto.memberIds.forEach((memberId) => {
      this.chatGateway.joinGroup(memberId, id);
    });

    return group;
  }

  @Delete(':id/members/:memberId')
  @ApiOperation({ summary: 'Xóa thành viên khỏi nhóm' })
  async removeMember(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Request() req,
  ) {
    const result = await this.chatGroupsService.removeMember(
      id,
      memberId,
      req.user.userId,
    );

    // Remove from WebSocket rooms
    this.chatGateway.leaveGroup(memberId, id);

    return result;
  }

  @Post(':id/leave')
  @ApiOperation({ summary: 'Rời khỏi nhóm' })
  async leaveGroup(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    const result = await this.chatGroupsService.leaveGroup(id, req.user.userId);

    // Remove from WebSocket rooms
    this.chatGateway.leaveGroup(req.user.userId, id);

    return result;
  }

  // Messages
  @Post(':id/messages')
  @ApiOperation({ summary: 'Gửi tin nhắn văn bản bền vững và chống trùng' })
  async sendMessage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendChatMessageDto,
    @Request() req,
    @Res({ passthrough: true }) response: Response,
  ) {
    this.abuseProtection.assertHttp('send', req.user.userId, req.ip);
    const result = await this.messageCommands.sendTextMessage(
      id,
      req.user.userId,
      dto,
    );
    response.status(result.httpStatus);
    const { httpStatus: _httpStatus, ...body } = result;
    return body;
  }

  @Post(':id/messages/image')
  @ApiOperation({
    summary: 'Gửi tin nhắn ảnh (multipart: file, clientMessageId, content?)',
  })
  @UseInterceptors(FileInterceptor('file', chatImageMulterConfig))
  async sendImageMessage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: SendChatImageDto,
    @Request() req,
    @Res({ passthrough: true }) response: Response,
  ) {
    this.abuseProtection.assertHttp('send', req.user.userId, req.ip);
    if (!file?.buffer?.length) {
      throw chatImageInvalid();
    }
    const result = await this.messageCommands.sendImageMessage(
      id,
      req.user.userId,
      file.buffer,
      dto,
    );
    response.status(result.httpStatus);
    const { httpStatus: _httpStatus, ...body } = result;
    return body;
  }

  @Get(':id/images/:fileName')
  @ApiOperation({ summary: 'Tải ảnh của một tin nhắn trong nhóm (có xác thực)' })
  async getChatImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('fileName') fileName: string,
    @Request() req,
    @Res() res: Response,
  ) {
    this.abuseProtection.assertHttp('image', req.user.userId, req.ip);
    const { absolutePath, contentType } =
      await this.messageQueries.resolveChatImage(id, req.user.userId, fileName);
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Nội dung riêng của nhóm: không cho cache dùng chung (proxy/CDN).
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(absolutePath, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ statusCode: 404, message: 'Không tìm thấy ảnh' });
      }
    });
  }

  @Get(':id/messages')
  @ApiOperation({ summary: 'Lấy lịch sử tin nhắn' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async getMessages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: LegacyChatPageQueryDto,
    @Request() req,
  ) {
    this.abuseProtection.assertHttp('history', req.user.userId, req.ip);
    return this.chatGroupsService.getGroupMessages(
      id,
      req.user.userId,
      query.page,
      query.limit,
    );
  }

  @Get(':id/messages/history')
  @ApiOperation({ summary: 'Lấy lịch sử tin nhắn bằng sequence cursor' })
  async getMessageHistory(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: HistoryMessagesQueryDto,
    @Request() req,
  ) {
    this.abuseProtection.assertHttp('history', req.user.userId, req.ip);
    return this.messageQueries.getHistory(id, req.user.userId, query);
  }

  @Get(':id/messages/catch-up')
  @ApiOperation({ summary: 'Lấy các tin nhắn bị lỡ sau sequence' })
  async catchUpMessages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CatchUpMessagesQueryDto,
    @Request() req,
  ) {
    this.abuseProtection.assertHttp('history', req.user.userId, req.ip);
    return this.messageQueries.getCatchUp(id, req.user.userId, query);
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Đánh dấu tất cả tin nhắn đã đọc' })
  async markAsRead(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkChatGroupReadDto,
    @Request() req,
  ) {
    return this.messageQueries.advanceReadCursor(id, req.user.userId, dto);
  }

  @Patch(':id/delivered')
  @ApiOperation({
    summary: 'Báo tin nhắn đã tới thiết bị (đã nhận) tới sequence',
  })
  async markAsDelivered(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkChatGroupDeliveredDto,
    @Request() req,
  ) {
    return this.messageQueries.advanceDeliveredCursor(id, req.user.userId, dto);
  }

  @Get(':id/receipts')
  @ApiOperation({ summary: 'Trạng thái đã nhận / đã xem của các thành viên' })
  async getReceipts(@Param('id', ParseUUIDPipe) id: string, @Request() req) {
    return this.chatGroupsService.getGroupReceipts(id, req.user.userId);
  }

  // Settings
  @Patch(':id/members/settings')
  @ApiOperation({ summary: 'Cập nhật cài đặt thành viên (màu chat, thông báo)' })
  async updateMemberSettings(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('chatColor') chatColor?: string,
    @Body('notificationsEnabled') notificationsEnabled?: boolean,
    @Request() req?,
  ) {
    return this.chatGroupsService.updateMemberSettings(
      id,
      req.user.userId,
      { chatColor, notificationsEnabled },
    );
  }

  // Media & Search
  @Get(':id/media')
  @ApiOperation({ summary: 'Lấy file và phương tiện trong nhóm' })
  @ApiQuery({ name: 'type', required: false, enum: ['image', 'video', 'document', 'all'] })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async getGroupMedia(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: LegacyChatMediaQueryDto,
    @Request() req,
  ) {
    this.abuseProtection.assertHttp('media', req.user.userId, req.ip);
    return this.chatGroupsService.getGroupMedia(
      id,
      req.user.userId,
      query.type,
      query.page,
      query.limit,
    );
  }

  @Get(':id/messages/search')
  @ApiOperation({ summary: 'Tìm kiếm tin nhắn trong nhóm' })
  @ApiQuery({ name: 'query', required: true })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async searchMessages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SearchChatMessagesQueryDto,
    @Request() req,
  ) {
    this.abuseProtection.assertHttp('search', req.user.userId, req.ip);
    const result = await this.messageQueries.searchMessages(
      id,
      req.user.userId,
      query,
    );
    if ('page' in result) {
      return { ...result, messages: result.data };
    }
    return {
      ...result,
      messages: result.data,
    };
  }
}
