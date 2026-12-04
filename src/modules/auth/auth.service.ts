import { Injectable, UnauthorizedException, ConflictException, NotFoundException, BadRequestException, Logger, Inject, forwardRef } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import { User, UserRole } from '../users/schemas/user.schema';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../email/email.service';
import { WalletsService } from '../wallets/wallets.service';
import { RewardsService } from '../rewards/rewards.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ReferralsService } from '../referrals/referrals.service';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
    private readonly notificationsService: NotificationsService,
    @Inject(forwardRef(() => WalletsService))
    private readonly walletsService: WalletsService,
    private readonly rewardsService: RewardsService,
    private readonly referralsService: ReferralsService,
  ) {}

  /**
   * Delivers the new student's referral code on the channel they are most likely to see.
   *
   * WhatsApp first because it is where this audience actually reads things, with the welcome
   * email as the fallback for anyone without a number. Controlled by
   * settings.referrals.sendCodeOnSignup, on by default.
   */
  private async sendReferralCodeWelcome(user: any): Promise<void> {
    try {
      if (!user?.referralCode) return;

      const setting = await this.userModel.db
        .collection('systemsettings')
        .findOne({ key: 'referrals' });
      const cfg: any = setting?.value || {};
      if (cfg.sendCodeOnSignup === false) return;

      const name = user.firstName || 'there';
      const message = [
        `Hi ${name}, Erranders Bot here 👋`,
        '',
        `Your referral code is *${user.referralCode}*`,
        '',
        'Share it with friends. When they sign up and use it, you get a cash back in your wallet.',
        '',
        'Tap Wallet in the app to see your balance.',
      ].join('\n');

      const target = user.phone;
      if (target) {
        await this.notificationsService.sendWhatsApp(target, message).catch(() => {});
      }

      if (user.email) {
        await this.emailService
          .sendWelcomeEmail(user.email, `${name} — your referral code is ${user.referralCode}`)
          .catch(() => {});
      }
    } catch {
      // Nothing here is worth failing a signup over.
    }
  }

  async register(registerDto: RegisterDto) {
    const existing = await this.userModel.findOne({ email: registerDto.email, role: registerDto.role });
    if (existing) {
      throw new ConflictException(`Email already registered as ${registerDto.role}`);
    }

    const isVendor = registerDto.role === UserRole.VENDOR;

    const hashedPassword = await bcrypt.hash(registerDto.password, 12);
    const user = await this.userModel.create({
      ...registerDto,
      password: hashedPassword,
      isVerified: true, // Verification not required
    });

    // Initialize Wallet
    await this.walletsService.getOrCreateWallet((user._id as unknown) as string);

    // Generate Referral Code for New User
    await this.rewardsService.generateReferralCode((user._id as unknown) as string);

    // Process Referral if applicable (using new tracked referral system)
    if (registerDto.referredBy) {
      await this.referralsService.processReferral((user._id as unknown) as string, registerDto.referredBy);
    }

    // Send welcome email directly
    this.emailService.sendWelcomeEmail(user.email, user.firstName).catch(err => {
      this.logger.warn(`Failed to send welcome email to ${user.email}: ${err.message}`);
    });

    // Tell the new student what their referral code is, so it is not a thing they have to go and
    // find. Fire and forget: a welcome message must never fail a signup.
    this.sendReferralCodeWelcome(user).catch((err) => {
      this.logger.warn(`Failed to send referral code to ${user.email}: ${err?.message || err}`);
    });

    const token = this.generateToken(user);
    const refreshToken = this.generateRefreshToken(user);

    return {
      user: this.sanitizeUser(user),
      token,
      refreshToken,
      requiresVerification: false,
      message: `Welcome to Erranders, ${user.firstName}! 🚀`,
    };
  }

  async login(loginDto: LoginDto) {
    const query: any = { email: loginDto.email };
    if (loginDto.role) {
      query.role = loginDto.role;
    }
    const users = await this.userModel.find(query).populate('adminDepartment');
    
    if (users.length === 0) {
      throw new UnauthorizedException('Invalid credentials');
    }
    
    // If multiple users match (should only happen if role isn't provided, which we must fix on the frontend), use the first one.
    const user = users[0];

    if (!user.isActive) {
      throw new UnauthorizedException('Account has been deactivated or deleted');
    }

    /*
     * Accounts created through Google have no password hash. bcrypt.compare() throws on an undefined hash, which turned
     * a simple "sign in with Google instead" into a 500 for the account that happens to be the admin.
     */
    if (!user.password) {
      throw new UnauthorizedException('This account signs in with Google. Use Continue with Google, or set a password.');
    }

    let isPasswordValid = false;
    try {
      isPasswordValid = await bcrypt.compare(loginDto.password, user.password);
    } catch {
      isPasswordValid = false;
    }

    if (!isPasswordValid) {
      // Never log the supplied password or the stored hash: logs are shipped and read by more people than the database.
      this.logger.warn(`Failed password attempt for ${user.email}`);
      throw new UnauthorizedException('Invalid credentials');
    }

    const token = this.generateToken(user);
    const refreshToken = this.generateRefreshToken(user);

    return {
      user: this.sanitizeUser(user),
      token,
      refreshToken,
    };
  }

  async firebaseLogin(idToken: string, role?: string, isSignUp: boolean = false) {
    let decodedToken;
    try {
      // Import here or at top of file
      const admin = require('firebase-admin');
      decodedToken = await admin.auth().verifyIdToken(idToken);
    } catch (error) {
      throw new UnauthorizedException('Invalid Firebase ID Token');
    }

    const { uid: firebaseUid, email, name } = decodedToken;

    if (!email) {
      throw new BadRequestException('Email is required from Firebase account');
    }

    const userRole = (role as UserRole) || UserRole.STUDENT;
    let isNewUser = false;

    // First try finding by firebaseUid + role
    let user = await this.userModel.findOne({ firebaseUid, role: userRole });

    if (!user) {
      // Try finding by firebaseUid without role (legacy records)
      user = await this.userModel.findOne({ firebaseUid });
      if (user && user.role === userRole) {
        // Match found
      } else if (!user) {
        // Try finding by email + role
        user = await this.userModel.findOne({ email, role: userRole });
        if (user) {
          user.firebaseUid = firebaseUid;
          await user.save();
        } else {
          // If not signing up, we should not create an account for them automatically
          if (!isSignUp) {
            throw new NotFoundException("Oops! We noticed you don't have an account yet. Please proceed to sign up with Google.");
          }

          // Create new user with the specified role
          isNewUser = true;
          const nameParts = (name || '').split(' ');
          user = await this.userModel.create({
            firstName: nameParts[0] || 'User',
            lastName: nameParts.slice(1).join(' ') || '',
            email,
            firebaseUid,
            role: userRole,
            isVerified: true,
          });
          
          // Initialize Wallet for new user
          await this.walletsService.getOrCreateWallet((user._id as unknown) as string);
          
          // Generate Referral Code for new user
          await this.rewardsService.generateReferralCode((user._id as unknown) as string);
        }
      } else {
        // firebaseUid exists but for a different role — look up or create for this role
        user = await this.userModel.findOne({ email, role: userRole });
        if (user) {
          user.firebaseUid = firebaseUid;
          await user.save();
        } else {
          isNewUser = true;
          const nameParts = (name || '').split(' ');
          user = await this.userModel.create({
            firstName: nameParts[0] || 'User',
            lastName: nameParts.slice(1).join(' ') || '',
            email,
            firebaseUid,
            role: userRole,
            isVerified: true,
          });
          
          await this.walletsService.getOrCreateWallet((user._id as unknown) as string);
          await this.rewardsService.generateReferralCode((user._id as unknown) as string);
        }
      }
    }

    const token = this.generateToken(user);
    const refreshToken = this.generateRefreshToken(user);

    return {
      user: this.sanitizeUser(user),
      token,
      refreshToken,
      isNewUser,
    };
  }

  async guestCheckout(guestDto: { firstName: string, lastName: string, email: string, phone: string }) {
    let user = await this.userModel.findOne({ email: guestDto.email });

    if (user) {
      if (!user.isGuest) {
        throw new BadRequestException('An account with this email already exists. Please login to continue.');
      }
      // Update guest info
      user.firstName = guestDto.firstName;
      user.lastName = guestDto.lastName;
      user.phone = guestDto.phone;
      await user.save();
    } else {
      user = await this.userModel.create({
        firstName: guestDto.firstName,
        lastName: guestDto.lastName,
        email: guestDto.email,
        phone: guestDto.phone,
        isGuest: true,
        isVerified: false,
      });

      // Initialize Wallet for guest
      await this.walletsService.getOrCreateWallet((user._id as unknown) as string);
    }

    const token = this.generateToken(user);
    const refreshToken = this.generateRefreshToken(user);

    return {
      user: this.sanitizeUser(user),
      token,
      refreshToken,
      message: 'Guest session created successfully.'
    };
  }

  async sendOTP(
    email: string, 
    method: 'email' | 'sms' | 'voice' = 'email',
    userId?: string
  ) {
    const user = await this.userModel.findOne({ email });
    if (!user) throw new NotFoundException('User not found');

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    user.otp = otp;
    user.otpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 min
    await user.save();

    if (method === 'sms' && user.phone) {
      const message = `Your Erranders verification code is ${otp}. It expires in 10 minutes.`;
      await this.notificationsService.sendSMS(user.phone, message, { forceSms: true });
      return { success: true, message: 'OTP sent via SMS' };
    }

    // Default or fallback to email
    await this.emailService.sendSignupOTP(email, user.firstName, otp);
    return { success: true, message: 'Verification code sent to your email 💌' };
  }

  async verifyOTP(email: string, otp: string) {
    const user = await this.userModel.findOne({ email });
    if (!user) throw new NotFoundException('User not found');

    if (!user.otp || !user.otpExpiry) {
      throw new BadRequestException('No OTP was requested. Tap "Resend" to get a new one ✨');
    }

    if (new Date() > user.otpExpiry) {
      throw new BadRequestException('That code expired! Tap "Resend" for a fresh one ⏰');
    }

    if (user.otp !== otp) {
      throw new BadRequestException('Hmm, that code doesn\'t match. Double-check and try again 🔢');
    }

    user.isVerified = true;
    user.otp = null as any;
    user.otpExpiry = null as any;
    await user.save();

    // Trigger Welcome Email
    try {
      await this.emailService.sendWelcomeEmail(user.email, user.firstName);
    } catch (e) {
      console.error('Failed to send welcome email:', e.message);
    }

    const token = this.generateToken(user);
    const refreshToken = this.generateRefreshToken(user);

    return {
      success: true,
      message: 'Email verified! You\'re officially legit 🎉',
      user: this.sanitizeUser(user),
      token,
      refreshToken,
    };
  }

  async forgotPassword(email: string) {
    const users = await this.userModel.find({ email });
    if (users.length === 0) {
      // Return success even if not found to prevent email enumeration
      return { success: true, message: 'If an account exists, a reset code has been sent 📬' };
    }

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    
    for (const user of users) {
      user.resetPasswordOtp = otp;
      user.resetPasswordOtpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 min
      await user.save();
    }

    await this.emailService.sendPasswordResetOTP(email, otp);
    return { success: true, message: 'Reset code sent! Check your inbox 💌' };
  }

  async verifyResetOTP(email: string, otp: string) {
    const users = await this.userModel.find({ email });
    if (users.length === 0) throw new NotFoundException('User not found');
    
    // We only need to check the first user since they share the same OTP
    const user = users[0];

    if (!user.resetPasswordOtp || !user.resetPasswordOtpExpiry) {
      throw new BadRequestException('No reset code was requested. Start the flow again ✨');
    }

    if (new Date() > user.resetPasswordOtpExpiry) {
      throw new BadRequestException('That code expired! Request a new one ⏰');
    }

    if (user.resetPasswordOtp !== otp) {
      throw new BadRequestException('Hmm, that code doesn\'t match. Double-check and try again 🔢');
    }

    return {
      success: true,
      message: 'Code verified! Now choose a strong new password 🔐'
    };
  }

  async resetPassword(resetDto: any) {
    const { email, otp, newPassword } = resetDto;
    const users = await this.userModel.find({ email });
    if (users.length === 0) {
      throw new BadRequestException('Invalid request');
    }
    
    const user = users[0];

    if (!user.resetPasswordOtp || !user.resetPasswordOtpExpiry) {
      throw new BadRequestException('No reset code was requested. Start the flow again ✨');
    }

    if (new Date() > user.resetPasswordOtpExpiry) {
      throw new BadRequestException('That code expired! Request a new one ⏰');
    }

    const matchUser = users.find(u => u.resetPasswordOtp === otp && u.resetPasswordOtpExpiry && new Date() <= u.resetPasswordOtpExpiry);
    
    if (!matchUser) {
      throw new BadRequestException('Invalid or expired reset code. Request a new one 🔢');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    
    for (const u of users) {
      u.password = hashedPassword;
      u.resetPasswordOtp = undefined as any;
      u.resetPasswordOtpExpiry = undefined as any;
      await u.save();
    }

    return { success: true, message: 'Password reset successful! 🎉' };
  }

  async changePassword(userId: string, changePasswordDto: any) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    const isPasswordValid = await bcrypt.compare(changePasswordDto.currentPassword, user.password);
    if (!isPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    const hashedPassword = await bcrypt.hash(changePasswordDto.newPassword, 12);
    user.password = hashedPassword;
    await user.save();

    return {
      success: true,
      message: 'Password securely updated! 🎉'
    };
  }

  async getProfile(userId: string) {
    const user = await this.userModel.findById(userId).populate('adminDepartment');
    if (!user) throw new NotFoundException('User not found');
    return this.sanitizeUser(user);
  }

  private generateToken(user: User): string {
    return this.jwtService.sign({
      sub: user._id,
      email: user.email,
      role: user.role,
    }, { expiresIn: '365d' });
  }

  private generateRefreshToken(user: User): string {
    return this.jwtService.sign(
      { sub: user._id, type: 'refresh' },
      { expiresIn: '365d' }
    );
  }

  async refresh(refreshToken: string) {
    try {
      const decoded = this.jwtService.verify(refreshToken);
      if (decoded.type !== 'refresh') {
        throw new UnauthorizedException('Invalid token type');
      }
      
      const user = await this.userModel.findById(decoded.sub);
      if (!user) throw new UnauthorizedException('User not found');
      
      return {
        token: this.generateToken(user),
        refreshToken: this.generateRefreshToken(user),
        user: this.sanitizeUser(user)
      };
    } catch (error) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
  }

  private sanitizeUser(user: User) {
    const obj = user.toObject();
    delete obj.password;
    delete obj.otp;
    delete obj.otpExpiry;
    return obj;
  }
}
