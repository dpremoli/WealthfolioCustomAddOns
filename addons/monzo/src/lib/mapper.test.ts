import { describe, it, expect } from 'vitest';
import {
  flexRepaymentCredit,
  isFlexRefund,
  isFlexRepayment,
  mapTransactionToActivity,
  payeeName,
  tallyByCategory,
} from './mapper';
import type { MonzoTransaction } from '../types';

function catTx(amount: number, category: string): MonzoTransaction {
  return {
    id: `t_${Math.random()}`,
    created: '2026-05-01T00:00:00.000Z',
    settled: '2026-05-01T00:00:00.000Z',
    amount,
    currency: 'GBP',
    description: '',
    notes: '',
    category,
    is_load: false,
    metadata: {},
  };
}

describe('tallyByCategory', () => {
  it('counts spending (debits) by resolved label and ignores credits', () => {
    const out = tallyByCategory([
      catTx(-500, 'eating_out'),
      catTx(-300, 'eating_out'),
      catTx(-1200, 'groceries'),
      catTx(2000, 'income'), // credit — ignored
    ]);
    expect(out).toEqual({ 'Eating Out': 2, Groceries: 1 });
  });

  it('applies user category-label overrides', () => {
    const out = tallyByCategory([catTx(-500, 'eating_out')], { eating_out: 'Dining' });
    expect(out).toEqual({ Dining: 1 });
  });

  it('returns an empty object when there is no spending', () => {
    expect(tallyByCategory([catTx(1000, 'income')])).toEqual({});
  });
});

describe('mapTransactionToActivity', () => {
  it('should map a withdrawal transaction correctly', () => {
    const tx: MonzoTransaction = {
      id: 'tx_001',
      created: '2026-05-01T14:30:00.000Z',
      settled: '2026-05-01T14:30:00.000Z',
      amount: -2500,
      currency: 'GBP',
      description: 'Coffee Shop',
      notes: '',
      category: 'eating_out',
      is_load: false,
      metadata: {},
    };

    const activity = mapTransactionToActivity(tx, 'acc-123');

    expect(activity.id).toBe('tx_001');
    expect(activity.accountId).toBe('acc-123');
    expect(activity.activityType).toBe('WITHDRAWAL');
    expect(activity.amount).toBe(25.0);
    expect(activity.currency).toBe('GBP');
    expect(activity.symbol).toBe('$CASH-GBP');
    expect(activity.isValid).toBe(true);
    expect(activity.isDraft).toBe(false);
    // Must be full ISO timestamp, not just a date (fixes 1am display bug)
    expect(activity.date).toBe('2026-05-01T14:30:00.000Z');
  });

  it('should map a deposit transaction correctly', () => {
    const tx: MonzoTransaction = {
      id: 'tx_002',
      created: '2026-05-02T09:15:00.000Z',
      settled: '2026-05-02T09:15:00.000Z',
      amount: 100000,
      currency: 'GBP',
      description: 'Salary',
      notes: '',
      category: 'income',
      is_load: false,
      metadata: {},
    };

    const activity = mapTransactionToActivity(tx, 'acc-123');

    expect(activity.activityType).toBe('DEPOSIT');
    expect(activity.amount).toBe(1000.0);
  });

  it('should include merchant name and category in comment', () => {
    const tx: MonzoTransaction = {
      id: 'tx_003',
      created: '2026-05-03T12:00:00.000Z',
      settled: '2026-05-03T12:00:00.000Z',
      amount: -1599,
      currency: 'GBP',
      description: 'Restaurant',
      notes: '',
      category: 'eating_out', // Formatted as "Eating Out" in the comment
      is_load: false,
      metadata: {},
      merchant: {
        name: "Mario's Pizza",
        category: 'restaurant',
        address: {
          city: 'London',
          country: 'GB',
        },
      },
    };

    const activity = mapTransactionToActivity(tx, 'acc-123');

    expect(activity.comment).toContain("Mario's Pizza");
    expect(activity.comment).toContain('Eating Out'); // tx.category formatted, not merchant.category
    expect(activity.comment).toContain('London');
  });

  it('should include foreign currency info in comment', () => {
    const tx: MonzoTransaction = {
      id: 'tx_004',
      created: '2026-05-04T15:30:00.000Z',
      settled: '2026-05-04T15:30:00.000Z',
      amount: -5000,
      currency: 'GBP',
      local_amount: -4500,
      local_currency: 'EUR',
      description: 'Foreign transaction',
      notes: '',
      category: 'shopping',
      is_load: false,
      metadata: {},
    };

    const activity = mapTransactionToActivity(tx, 'acc-123');

    expect(activity.comment).toContain('EUR 45.00');
  });

  it('should default to GBP when currency is missing', () => {
    const tx: MonzoTransaction = {
      id: 'tx_005',
      created: '2026-05-05T10:00:00.000Z',
      settled: '2026-05-05T10:00:00.000Z',
      amount: -1000,
      currency: '',
      description: 'Unknown currency',
      notes: '',
      category: 'general',
      is_load: false,
      metadata: {},
    };

    const activity = mapTransactionToActivity(tx, 'acc-123');

    expect(activity.currency).toBe('GBP');
    expect(activity.symbol).toBe('$CASH-GBP');
  });

  it('uses the cash symbol of the transaction currency, never a bare code', () => {
    const tx: MonzoTransaction = {
      id: 'tx_eur',
      created: '2026-05-05T10:00:00.000Z',
      settled: '2026-05-05T10:00:00.000Z',
      amount: -1000,
      currency: 'eur',
      description: 'Euro account',
      notes: '',
      category: 'general',
      is_load: false,
      metadata: {},
    };
    expect(mapTransactionToActivity(tx, 'acc-123').symbol).toBe('$CASH-EUR');
  });

  it('ignores an unexpanded merchant id (string) and keeps the comment unchanged', () => {
    const tx: MonzoTransaction = {
      id: 'tx_str',
      created: '2026-05-05T10:00:00.000Z',
      settled: '2026-05-05T10:00:00.000Z',
      amount: -1000,
      currency: 'GBP',
      description: 'TESCO 1234',
      notes: '',
      category: 'groceries',
      is_load: false,
      metadata: {},
      merchant: 'merch_0000abcdef',
    };
    expect(mapTransactionToActivity(tx, 'acc-123').comment).toBe('TESCO 1234 | Groceries');
  });

  it('keeps the comment format: name | category | city, country | FOREIGN amt | Note: notes', () => {
    const tx: MonzoTransaction = {
      id: 'tx_fmt',
      created: '2026-05-05T10:00:00.000Z',
      settled: '2026-05-05T10:00:00.000Z',
      amount: -5000,
      currency: 'GBP',
      local_amount: -5900,
      local_currency: 'EUR',
      description: 'RAW',
      notes: 'birthday',
      category: 'eating_out',
      is_load: false,
      metadata: {},
      merchant: { name: 'Bistro', address: { city: 'Paris', country: 'FR' } },
    };
    expect(mapTransactionToActivity(tx, 'acc-123').comment).toBe(
      'Bistro | Eating Out | Paris, FR | EUR 59.00 | Note: birthday',
    );
  });
});

describe('isFlexRepayment', () => {
  const base: MonzoTransaction = {
    id: 'tx_flex',
    created: '2026-05-06T10:00:00.000Z',
    settled: '2026-05-06T10:00:00.000Z',
    amount: -5000,
    currency: 'GBP',
    description: 'Flex',
    notes: '',
    category: 'transfers',
    is_load: false,
    metadata: {},
  };

  it('flags the monthly Flex repayment on the current account', () => {
    expect(isFlexRepayment(base)).toBe(true);
  });

  it('matches when the name comes from the merchant field', () => {
    const tx: MonzoTransaction = {
      ...base,
      description: '',
      merchant: { name: 'Monzo Flex' },
    };
    expect(isFlexRepayment(tx)).toBe(true);
  });

  it('does not flag a normal transfer', () => {
    const tx: MonzoTransaction = { ...base, description: 'Bank transfer' };
    expect(isFlexRepayment(tx)).toBe(false);
  });

  it('does not flag a Flex purchase (real merchant, not a transfer)', () => {
    const tx: MonzoTransaction = {
      ...base,
      category: 'groceries',
      description: 'Tesco',
      merchant: { name: 'Tesco' },
    };
    expect(isFlexRepayment(tx)).toBe(false);
  });
});

describe('payee names for transfers', () => {
  const transfer = (over: Partial<MonzoTransaction>): MonzoTransaction => ({
    id: 'tx_tr',
    created: '2026-10-01T10:00:00.000Z',
    settled: '2026-10-01T10:00:00.000Z',
    amount: -3000,
    currency: 'GBP',
    description: 'Dennis Premoli',
    notes: '',
    category: 'personal_care',
    is_load: false,
    metadata: {},
    merchant: null,
    counterparty: { name: 'Sheffield Springers Volleyball Club', sort_code: '000000', account_number: '12345678' },
    ...over,
  });
  const me = new Set(['dennis premoli']);

  it('names who the money went to, not the default reference (the sender\'s own name)', () => {
    expect(mapTransactionToActivity(transfer({}), 'acc', {}, me).comment).toBe(
      'Sheffield Springers Volleyball Club | Personal Care',
    );
  });

  it('keeps a reference that says something', () => {
    expect(mapTransactionToActivity(transfer({ description: 'Subs October' }), 'acc', {}, me).comment).toBe(
      'Sheffield Springers Volleyball Club | Personal Care | Ref: Subs October',
    );
  });

  it('uses the name, not the internal user id, for Monzo-to-Monzo payments', () => {
    const p2p = transfer({ description: 'user_0000AbCdEf', counterparty: { preferred_name: 'Sam Smith', user_id: 'user_0000AbCdEf' } });
    expect(mapTransactionToActivity(p2p, 'acc', {}, me).comment).toBe('Sam Smith | Personal Care');
    expect(payeeName({ ...p2p, counterparty: null })).toBe('');
  });
});

describe('refunds', () => {
  const credit = (over: Partial<MonzoTransaction>): MonzoTransaction => ({
    id: 'tx_rf',
    created: '2026-10-03T03:05:00.000Z',
    settled: '2026-10-03T03:05:00.000Z',
    amount: 285,
    currency: 'GBP',
    description: 'TRAINLINE',
    notes: '',
    category: 'holidays',
    is_load: false,
    metadata: {},
    merchant: { name: 'Trainline' },
    ...over,
  });

  it('imports money back on a spending category as a REFUND credit, not income', () => {
    expect(mapTransactionToActivity(credit({}), 'acc')).toMatchObject({ activityType: 'CREDIT', subtype: 'REFUND', amount: 2.85 });
  });

  it('keeps income, top-ups, transfers and vague General credits as deposits', () => {
    for (const over of [{ category: 'income' }, { is_load: true }, { category: 'transfers' }, { category: 'general' }]) {
      expect(mapTransactionToActivity(credit(over), 'acc')).toMatchObject({ activityType: 'DEPOSIT', subtype: undefined });
    }
  });
});

describe('Flex <-> current account transfers', () => {
  const repayment: MonzoTransaction = {
    id: 'tx_repay',
    created: '2026-05-06T10:00:00.000Z',
    settled: '2026-05-06T10:00:00.000Z',
    amount: -5000,
    currency: 'GBP',
    description: 'Flex',
    notes: '',
    category: 'transfers',
    is_load: false,
    metadata: {},
  };
  const refundIn: MonzoTransaction = {
    ...repayment,
    id: 'tx_refund_in',
    amount: 1999,
    description: 'Refunded (Flex)',
    category: 'shopping',
  };
  const refundOut: MonzoTransaction = { ...refundIn, id: 'tx_refund_out', amount: -1999 };

  it('recognises "Refunded (Flex)" in the description, notes or merchant name', () => {
    expect(isFlexRefund(refundIn)).toBe(true);
    expect(isFlexRefund({ ...refundIn, description: 'ASOS', notes: 'refunded (flex)' })).toBe(true);
    expect(isFlexRefund({ ...refundIn, description: '', merchant: { name: 'Refunded (Flex)' } })).toBe(true);
    expect(isFlexRefund({ ...refundIn, description: 'Refunded by ASOS' })).toBe(false);
    expect(isFlexRefund({ ...refundIn, description: 'Flex', notes: 'Returned from Flex for Refund from Monzo' })).toBe(true);
    expect(isFlexRefund({ ...refundIn, description: 'ASOS', notes: 'Shoes I returned from Flex' })).toBe(false);
    expect(isFlexRefund({ ...refundIn, description: 'Flex' })).toBe(false);
  });

  it('maps the repayment on the current account to an internal TRANSFER_OUT', () => {
    const a = mapTransactionToActivity(repayment, 'wf-current');
    expect(a).toMatchObject({
      id: 'tx_repay',
      accountId: 'wf-current',
      activityType: 'TRANSFER_OUT',
      amount: 50,
      symbol: '$CASH-GBP',
      isExternal: false,
    });
    expect(a.subtype).toBeUndefined();
  });

  it('maps the repayment onto the Flex account as a matching TRANSFER_IN with its own id', () => {
    const out = mapTransactionToActivity(repayment, 'wf-current');
    const inn = flexRepaymentCredit(repayment, 'wf-flex');
    expect(inn).toMatchObject({
      id: 'tx_repay:flex-in',
      accountId: 'wf-flex',
      activityType: 'TRANSFER_IN',
      amount: out.amount,
      date: out.date,
      currency: out.currency,
      symbol: '$CASH-GBP',
      isExternal: false,
    });
    expect(inn.comment).toBe(out.comment);
  });

  it('maps both legs of a Flex refund as transfers, not as a withdrawal and a refund credit', () => {
    expect(mapTransactionToActivity(refundIn, 'wf-current')).toMatchObject({
      activityType: 'TRANSFER_IN',
      amount: 19.99,
      isExternal: false,
    });
    expect(mapTransactionToActivity(refundIn, 'wf-current').subtype).toBeUndefined();
    expect(mapTransactionToActivity(refundOut, 'wf-flex')).toMatchObject({
      activityType: 'TRANSFER_OUT',
      amount: 19.99,
      isExternal: false,
    });
  });

  it('still maps an ordinary refund as a CREDIT and a purchase as a WITHDRAWAL', () => {
    const refund = { ...refundIn, description: 'ASOS', id: 'tx_plain_refund' };
    expect(mapTransactionToActivity(refund, 'wf')).toMatchObject({ activityType: 'CREDIT', subtype: 'REFUND' });
    expect(mapTransactionToActivity({ ...refund, amount: -500 }, 'wf').activityType).toBe('WITHDRAWAL');
  });

  it('leaves savings moves out of the spending tally', () => {
    expect(tallyByCategory([{ ...refundOut, category: 'savings', description: 'Trading 212' }])).toEqual({});
  });

  it('leaves transfers out of the spending tally', () => {
    expect(tallyByCategory([repayment, refundOut])).toEqual({});
  });
});
