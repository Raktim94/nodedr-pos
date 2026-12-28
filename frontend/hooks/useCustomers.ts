"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { Customer } from "@/lib/types";
import { queryKeys } from "@/lib/queryKeys";

export function useCustomers(search = "") {
  return useQuery({
    queryKey: ["customers", search],
    queryFn: () => api.get<Customer[]>(`/customers${search ? `?q=${encodeURIComponent(search)}` : ""}`),
  });
}

export interface DueSummary {
  totalDue: number;
  customersWithDue: number;
}

export function useDueSummary() {
  return useQuery({
    queryKey: ["customers", "due-summary"],
    queryFn: () => api.get<DueSummary>("/customers/due-summary"),
  });
}

export function useTopDueCustomers(limit = 5) {
  return useQuery({
    queryKey: ["customers", "top-due", limit],
    queryFn: () => api.get<Customer[]>(`/customers/top-due?limit=${limit}`),
  });
}

export interface CustomerInput {
  name: string;
  phone: string;
  email?: string;
}

export function useCreateCustomer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CustomerInput) => api.post<Customer>("/customers", data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.customers }),
  });
}

export function useSettleDue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, amount, note, method }: { id: number; amount: number; note?: string; method?: "CASH" | "UPI" | "CARD" }) =>
      api.post<Customer>(`/customers/${id}/settle-due`, { amount, note, method }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.customers }),
  });
}
