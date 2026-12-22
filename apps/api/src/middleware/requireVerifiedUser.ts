import type { NextFunction, Request, Response } from 'express';
import { firebaseAuth } from '../lib/firebaseAdmin.js';
import { prisma } from '../lib/prisma.js';

export interface AuthenticatedUser {
  id: string;
  firebaseUid: string;
  email: string;
  phoneNumber: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export async function requireVerifiedUser(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (!token) {
    res.status(401).json({ code: 'UNAUTHORIZED', message: 'Missing bearer token' });
    return;
  }

  let decoded;
  try {
    decoded = await firebaseAuth.verifyIdToken(token);
  } catch {
    res.status(401).json({ code: 'INVALID_TOKEN', message: 'Invalid or expired token' });
    return;
  }

  const emailVerified =
    decoded.email_verified === true && typeof decoded.email === 'string';
  const phoneVerified =
    typeof decoded.phone_number === 'string' && decoded.phone_number.length > 0;

  if (!emailVerified || !phoneVerified) {
    res.status(403).json({
      code: 'VERIFICATION_REQUIRED',
      emailVerified,
      phoneVerified,
    });
    return;
  }

  // emailVerified/phoneVerified above guarantee both values are non-empty strings.
  const email = decoded.email as string;
  const phoneNumber = decoded.phone_number as string;

  let data;
  try {
    data = await prisma.user.upsert({
      where: { firebaseUid: decoded.uid },
      create: {
        firebaseUid: decoded.uid,
        email,
        phoneNumber,
        isVerified: true,
      },
      update: {
        email,
        phoneNumber,
        isVerified: true,
      },
      select: { id: true, firebaseUid: true, email: true, phoneNumber: true },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    next(new Error(`Failed to upsert user: ${message}`));
    return;
  }

  req.user = {
    id: data.id,
    firebaseUid: data.firebaseUid,
    email: data.email,
    phoneNumber: data.phoneNumber,
  };
  next();
}
