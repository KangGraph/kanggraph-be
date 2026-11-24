import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { z } from 'zod';
const credentialsSchema = z.object({ email: z.email(), password: z.string().min(10).max(4096) });
import type { Request, Response } from 'express';
import { AuthService } from './auth.service.js';

@Controller('auth')
export class AuthController {
  constructor(private readonly service: AuthService) {}
  private token(req: Request) { return req.cookies?.kg_session as string | undefined; }
  @Post('register') async register(@Body({ schema: credentialsSchema }) body: { email: string; password: string }, @Res({ passthrough: true }) res: Response) {
    const user = await this.service.register(body.email, body.password);
    res.cookie('kg_session', await this.service.createSession(user.id), { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 30 * 864e5 });
    return { user };
  }
  @Post('login') @HttpCode(200) async login(@Body({ schema: credentialsSchema }) body: { email: string; password: string }, @Res({ passthrough: true }) res: Response) {
    const user = await this.service.login(body.email, body.password);
    res.cookie('kg_session', await this.service.createSession(user.id), { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 30 * 864e5 });
    return { user };
  }
  @Get('session') async session(@Req() req: Request) { return { user: await this.service.user(this.token(req)) }; }
  @Post('logout') @HttpCode(204) async logout(@Req() req: Request, @Res() res: Response) { await this.service.logout(this.token(req)); res.clearCookie('kg_session', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' }); res.status(204).send(); }
}
