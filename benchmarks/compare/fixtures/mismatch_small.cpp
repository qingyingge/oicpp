#include <iostream>

int main() {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    long long value = 0;
    long long sum = 0;
    while (std::cin >> value) sum += value;
    std::cout << ((sum + 1) % 1000000007LL) << '\n';
    return 0;
}
