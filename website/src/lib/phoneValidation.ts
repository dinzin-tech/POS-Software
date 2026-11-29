/**
 * Indian and international mobile phone number validator for checkout.
 * Cleans phone input and verifies valid 10-digit mobile phone pattern (starts with 6, 7, 8, or 9 for Indian mobile numbers).
 */
export interface PhoneValidationResult {
  isValid: boolean;
  cleanDigits: string;
  formattedDisplay: string;
  error?: string;
}

export function validateCustomerPhone(input: string): PhoneValidationResult {
  if (!input) {
    return {
      isValid: false,
      cleanDigits: '',
      formattedDisplay: '',
      error: 'Please enter a valid 10-digit mobile number.',
    };
  }

  // Remove whitespace, dashes, parens, and leading country code +91 or 091 or 0
  let digits = input.trim().replace(/\D/g, '');

  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  if (digits.length === 0) {
    return {
      isValid: false,
      cleanDigits: '',
      formattedDisplay: '',
      error: 'Please enter your 10-digit mobile number.',
    };
  }

  if (digits.length !== 10) {
    return {
      isValid: false,
      cleanDigits: digits,
      formattedDisplay: digits,
      error: `Phone number must be exactly 10 digits (currently ${digits.length}).`,
    };
  }

  // Standard Indian mobile prefix check (6, 7, 8, 9)
  if (!/^[6-9]\d{9}$/.test(digits)) {
    return {
      isValid: false,
      cleanDigits: digits,
      formattedDisplay: digits,
      error: 'Please enter a valid mobile number starting with 6, 7, 8, or 9.',
    };
  }

  // Format as XXXXX XXXXX for readability
  const formattedDisplay = `${digits.slice(0, 5)} ${digits.slice(5)}`;

  return {
    isValid: true,
    cleanDigits: digits,
    formattedDisplay,
  };
}
