"""Exact enumeration of an L x L periodic square Ising model, h=0, J=k_B=1."""
from itertools import product
from math import exp, fsum, isclose

def exact(L, T):
    n = L * L
    bonds = [(x + y*L, j) for y in range(L) for x in range(L)
             for j in (((x+1)%L) + y*L, x + ((y+1)%L)*L)]
    assert len({tuple(sorted(pair)) for pair in bonds}) == 2*n
    weights = {}
    for s in product((-1, 1), repeat=n):
        E = -sum(s[i]*s[j] for i,j in bonds)
        key = (E, sum(s))
        weights[key] = weights.get(key, 0) + 1
    assert sum(weights.values()) == 2**n
    assert all(count == weights[E,-M] for (E,M),count in weights.items())
    w = [(M/n, count * exp(-(E+2*n)/T)) for (E,M),count in weights.items()]
    Z = fsum(p for m,p in w)
    mean = fsum(m*p for m,p in w)/Z
    mag = fsum(abs(m)*p for m,p in w)/Z
    sq = fsum(m*m*p for m,p in w)/Z
    chi, chi_abs = n*(sq - mean**2)/T, n*(sq - mag**2)/T
    assert mean == 0 and isclose(chi - chi_abs, n*mag**2/T)
    return chi, chi_abs

if __name__ == "__main__":
    print("L,T,states,chi,chi_abs")
    for L in (3, 4):
        T = 2.4
        chi, chi_abs = exact(L,T)
        print(f"{L},{T},{2**(L*L)},{chi:.6f},{chi_abs:.6f}")
