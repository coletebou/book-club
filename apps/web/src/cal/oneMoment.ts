/**
 * A short local "One moment" prompt (D355), the same recording the CarPlay path plays (apps/mobile/src/carplay/oneMoment.ts),
 * so a slow answer is acknowledged without a provider call. Base64 of an MP3; played from a blob URL, as the page's
 * content security policy allows media from `blob:` and not from `data:`.
 */
const ONE_MOMENT_MP3 =
  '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' +
  'NMLKyMlnu9Td//MoxE4OESq4AMPEOIrPSurPAsktEaXbjxXyYQn1mX27qnyuS2b91WWzVTGofWoA6OKQoCDNytnxs6MAfSCO' +
  'UhRAzS/Yo2QP//MoxFANmLa6SA4aFHks1JwrCCOiTVTx3liV/wbLZqW1fPLU/Oe3/FZXJNh2AIr88hIOCeOiDNRrBQJfzI0x' +
  'EhwMGMVisq8i//MoxFQOMKaxug5WEBLKulq3Okv5Z3kr/+tAFCRobt///8l///y1AFulAFOgg8KFDEw09JRC4biSwaX/////' +
  '+rHPDREVF0qf//MoxFYNKE6llB5YCCrRKfNr6ELH/poGXMAbyxT0XGEYAa/UD2cK7Jdn/q/uVTndNbya7NIRzkUOgeZc7VtI' +
  'ytJdqEQnSCmR//MoxFwM8DqIHg4YBABAwD7NkvVU60TpEEtdkgoNAsQf///+mtWZO1Matxh4MgmI2nSMAsZHRKZUJnlqF9tM' +
  'WOkQ6r/+SW4k//MoxGMMwnaYvhAEvLMPOsUqDhyxRcLgwRVL1iPmutOnbVPQr/+wAhotO/V1ncsDVdLEMpeVf+VDX1G6v0f5' +
  '70UAhNyRhKJA//MoxGsNCAaUvgAEAJI6oFBAcEAC6Ms1p1/o6Vcr/3//+/+qj1/+y7Uvq1qVAPm230kjkEKwWWiQVDlbnJru' +
  'uJfn/Yzb9du///MoxHELqDJgCjJeAL0J25Lp66+j7///2q3TCgAo7b9d5ZGhhQUjLrlqyNm+V1Pqll5X/3ep/njss+z6n//4' +
  'l3+S//kaZg/A//MoxH0JkCJdvDMQABhJRMhaWBgYQZn////////8VFP4qzULCoqKiooLRYWFRWsUFmiwsK1MQU1FMy4xMDBV' +
  'VVVVVVVVVVVV//MoxJEKWCZpvhJGAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVV//MoxKIKIBpaXhGGAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVV//MoxLQKqDWJRDDCJFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVV';

/** The cue as a Blob to play, made when it is needed. */
export function oneMomentBlob(): Blob {
  const binary = atob(ONE_MOMENT_MP3);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: 'audio/mpeg' });
}
