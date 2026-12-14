import type { NextFunction, Request, Response } from 'express';
import { firebaseAuth } from '../lib/firebaseAdmin.js';
import { supabase } from '../lib/supabase.js';

export interface AuthenticatedUser {
  id: string;
  firebaseUid: string;
  email: string;
  phoneNumber: string;
}

interface UserRow {
  id: string;
  firebase_uid: string;
  email: string;
  phone_number: string;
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

  const { data, error } = await supabase
    .from('users')
    .upsert(
      {
        firebase_uid: decoded.uid,
        email: decoded.email,
        phone_number: decoded.phone_number,
        is_verified: true,
      },
      { onConflict: 'firebase_uid' },
    )
    .select('id, firebase_uid, email, phone_number')
    .single<UserRow>();

  if (error) {
    next(new Error(`Failed to upsert user: ${error.message}`));
    return;
  }

  req.user = {
    id: data.id,
    firebaseUid: data.firebase_uid,
    email: data.email,
    phoneNumber: data.phone_number,
  };
  next();
}
